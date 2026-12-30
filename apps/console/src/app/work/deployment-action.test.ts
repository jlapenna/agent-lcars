import { beforeEach, expect, it, vi } from 'vitest';

import { inspectDeployment } from './deployment-action';

const github = vi.hoisted(() => ({
  auth: vi.fn(),
  pull: vi.fn(),
  listWorkflowRuns: vi.fn(),
  getWorkflowRun: vi.fn(),
  deployRuns: vi.fn(),
  listJobsForWorkflowRunAttempt: vi.fn(),
  listDeployments: vi.fn(),
  listDeploymentStatuses: vi.fn(),
}));
vi.mock('@/auth', () => ({
  auth: github.auth,
  githubAccessTokenFor: () => 'user',
  withFreshGithubAccessToken: vi.fn(),
}));
vi.mock('@/lib/github-client', () => ({
  getWatchedRepos: () => [
    { owner: 'a', name: 'console' },
    { owner: 'a', name: 'example' },
  ],
  getGithubClient: () => ({
    rest: { pulls: { get: github.pull }, actions: github },
  }),
  createGithubUserClient: () => ({ rest: { repos: github } }),
}));
vi.mock('@/lib/deploy-status', () => ({ deployRuns: github.deployRuns }));
vi.mock('@/lib/deployment', () => ({
  controlPlaneRepository: () => 'a/console',
}));
const sha = 'a'.repeat(40);
const at = '2026-12-23T10:00:00Z';
const run = {
  id: 99,
  run_number: 31,
  run_attempt: 2,
  path: '.github/workflows/deploy-console.yml',
  head_sha: 'b'.repeat(40),
  display_title: 'Deploy console [source:' + sha + ']',
  event: 'workflow_run',
  head_branch: 'main',
  status: 'completed',
  conclusion: 'success',
  html_url: 'https://github.com/a/console/actions/runs/99',
};
const step = {
  name: 'Verify the deployed console is serving',
  completed_at: at,
  conclusion: 'success',
};
const probe = (conclusion: string) =>
  github.listJobsForWorkflowRunAttempt.mockResolvedValue({
    data: {
      jobs: [
        {
          name: 'deploy',
          conclusion: 'success',
          steps: [{ ...step, conclusion }],
        },
      ],
    },
  });
function deployments(runs: (typeof run)[], manual: (typeof run)[] = []) {
  github.listWorkflowRuns.mockImplementation(
    async ({ workflow_id, event }) => ({
      data: {
        workflow_runs:
          workflow_id === 'ci.yml'
            ? [{ head_sha: sha, status: 'completed', updated_at: at }]
            : event === 'workflow_dispatch'
              ? manual
              : runs,
      },
    }),
  );
}
beforeEach(() => {
  vi.resetAllMocks();
  github.auth.mockResolvedValue({ user: { id: 'admin', isAdmin: true } });
  github.pull.mockResolvedValue({
    data: { merged: true, merge_commit_sha: sha },
  });
  github.deployRuns.mockResolvedValue([[]]);
  deployments([run]);
  probe('success');
});
it('requires admin and a watched pull number before a live read', async () => {
  github.auth.mockResolvedValueOnce(null);
  await expect(inspectDeployment('a/console', 1)).rejects.toThrow(
    'Unauthorized',
  );
  await inspectDeployment('a/private', 1);
  await inspectDeployment('a/console', -1);
  expect(github.pull).not.toHaveBeenCalled();
});
it('does not claim deployment while the source CI run is pending', async () => {
  github.listWorkflowRuns.mockResolvedValueOnce({
    data: { workflow_runs: [{ head_sha: sha, status: 'queued' }] },
  });
  expect((await inspectDeployment('a/console', 1)).state).toBe('Unverified');
  expect(github.listJobsForWorkflowRunAttempt).not.toHaveBeenCalled();
});
it('verifies an exact source after main moves ahead of the triggering merge', async () => {
  expect(await inspectDeployment('a/console', 1)).toEqual({
    state: 'Verified',
    sha,
    at,
    href: run.html_url,
  });
  expect(github.listWorkflowRuns).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({
      workflow_id: 'ci.yml',
      head_sha: sha,
      event: 'push',
    }),
  );
  expect(github.listWorkflowRuns).toHaveBeenCalledWith({
    owner: 'a',
    repo: 'console',
    workflow_id: 'deploy-console.yml',
    event: 'workflow_run',
    branch: 'main',
    created: '2026-12-23T09:30:00Z..2026-12-23T10:30:00Z',
    per_page: 100,
  });
  expect(github.listJobsForWorkflowRunAttempt).toHaveBeenCalledWith(
    expect.objectContaining({ run_id: 99, attempt_number: 2 }),
  );
  probe('skipped');
  expect((await inspectDeployment('a/console', 1)).state).toBe('Unverified');
});
it.each([
  {
    head_sha: sha,
    display_title: 'Deploy console [source:' + 'b'.repeat(40) + ']',
  },
  { head_branch: 'unrelated' },
  { path: '.github/workflows/ci.yml' },
  { display_title: 'Other' },
  { event: 'pull_request' },
  { conclusion: 'skipped' },
])('ignores unrelated or skipped runs %j', async (patch) => {
  deployments([{ ...run, ...patch }]);
  expect((await inspectDeployment('a/console', 1)).state).toBe('Unverified');
  expect(github.listJobsForWorkflowRunAttempt).not.toHaveBeenCalled();
});
const manual = {
  ...run,
  id: 101,
  run_number: 33,
  event: 'workflow_dispatch',
  html_url: 'https://github.com/a/console/actions/runs/101',
};
it('uses a later manual recovery for the exact source even outside the CI time window', async () => {
  deployments(
    [{ ...run, conclusion: 'failure' }],
    [
      manual,
      {
        ...manual,
        id: 102,
        run_number: 34,
        display_title: 'Deploy console [source:' + 'c'.repeat(40) + ']',
      },
    ],
  );
  expect(await inspectDeployment('a/console', 1)).toEqual({
    state: 'Verified',
    sha,
    at,
    href: manual.html_url,
  });
  expect(github.listWorkflowRuns).toHaveBeenCalledWith({
    owner: 'a',
    repo: 'console',
    branch: 'main',
    workflow_id: 'deploy-console.yml',
    event: 'workflow_dispatch',
    per_page: 100,
  });
  expect(github.listJobsForWorkflowRunAttempt).toHaveBeenCalledWith(
    expect.objectContaining({ run_id: 101, attempt_number: 2 }),
  );
});
it('rechecks a recorded recovery older than the manual run list even without a retained CI push', async () => {
  github.deployRuns.mockResolvedValue([
    [{ run: 101, workflow: 'deploy-console.yml', status: 'verified' }],
  ]);
  github.listWorkflowRuns.mockResolvedValue({ data: { workflow_runs: [] } });
  github.getWorkflowRun.mockResolvedValue({ data: manual });
  expect((await inspectDeployment('a/console', 1)).state).toBe('Verified');
  expect(github.getWorkflowRun).toHaveBeenCalledWith({
    owner: 'a',
    repo: 'console',
    run_id: 101,
  });
  probe('skipped');
  expect((await inspectDeployment('a/console', 1)).state).toBe('Unverified');
});
it('keeps a newer failure over an older manual recovery', async () => {
  deployments(
    [{ ...run, run_number: 34, id: 106, conclusion: 'failure' }],
    [manual],
  );
  expect((await inspectDeployment('a/console', 1)).state).toBe(
    'Workflow failed',
  );
});
it('does not use an older success after a failed attempt', async () => {
  deployments([run, { ...run, run_number: 32, conclusion: 'failure' }]);
  expect(await inspectDeployment('a/console', 1)).toEqual({
    state: 'Workflow failed',
    sha,
    href: run.html_url + '/attempts/2',
  });
});
it('does not treat an open PR test merge SHA as delivery', async () => {
  github.pull.mockResolvedValue({
    data: { merged: false, merge_commit_sha: sha },
  });
  expect((await inspectDeployment('a/console', 1)).state).toBe('Unverified');
  expect(github.listWorkflowRuns).not.toHaveBeenCalled();
});
it('distinguishes a production report from verification and unavailable access', async () => {
  github.listDeployments.mockResolvedValue({
    data: [
      { id: 23, sha, environment: 'production', production_environment: true },
    ],
  });
  github.listDeploymentStatuses.mockResolvedValue({
    data: [{ state: 'success', created_at: at, log_url: run.html_url }],
  });
  expect(await inspectDeployment('a/example', 7)).toEqual({
    state: 'Reported',
    sha,
    at,
    href: run.html_url,
  });
  github.listDeployments.mockRejectedValue(new Error('permission denied'));
  expect(await inspectDeployment('a/example', 7)).toEqual({
    state: 'Unavailable',
  });
});
