import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { deployRuns } from '../../lib/deploy-status';
import {
  deliveryRefs,
  DeployStatus,
  readDeployStatus,
  recentPulls,
} from './deploy-status';

const { read } = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../../lib/orchestrator-runtime', () => ({
  createOrchestratorRuntime: () => ({
    store: { readGithubAnchorProjection: read },
  }),
}));
vi.mock('../../lib/deploy-status', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/deploy-status')>()),
  deployRuns: vi.fn(),
}));

const repo = 'jlapenna/agent-lcars';
const prKey = repo + '#42';
const mergeCommit = 'abcd1234'.repeat(5);
const merged = { kind: 'pr', mergedAt: '2026-12-02T12:00:00Z', mergeCommit };

it('links the matching deploy attempt and names the merged revision', async () => {
  read.mockResolvedValue(merged);
  vi.mocked(deployRuns).mockResolvedValue([
    [
      {
        workflow: 'deploy.yml',
        phase: 'completed',
        run: 77,
        attempt: 2,
        status: 'failure',
        updatedAt: merged.mergedAt,
      },
    ],
  ]);
  render(await DeployStatus({ prKey }));
  expect(deployRuns).toHaveBeenCalledWith([{ repo, mergeCommit }]);
  expect(screen.getByText(/abcd1234/)).toBeVisible();
  expect(
    screen.getByRole('link', { name: /deploy.yml · Deploy workflow failed/ }),
  ).toHaveAttribute(
    'href',
    'https://github.com/' + repo + '/actions/runs/77/attempts/2',
  );
});

it.each([
  ['verified', 'Verified'],
  ['success', undefined],
  ['skipped', undefined],
  ['in_progress', 'In progress'],
])(
  'uses recorded %s evidence in the deployment stage',
  async (status, expected) => {
    vi.mocked(deployRuns).mockResolvedValueOnce([
      [
        {
          workflow: 'deploy-console.yml',
          phase: status === 'in_progress' ? 'in_progress' : 'completed',
          run: 77,
          attempt: 2,
          status,
          updatedAt: merged.mergedAt,
        },
      ],
    ]);
    const record = await readDeployStatus({ prKey, mergeCommit });
    expect(record?.stage).toBe(expected);
  },
);

it('does not assign a deploy to an unmerged PR or an unwatched repository', async () => {
  read.mockResolvedValue({ ...merged, mergedAt: null });
  expect(await DeployStatus({ prKey })).toBeNull();
  expect(await DeployStatus({ prKey: 'elsewhere/repo#42' })).toBeNull();
});

it('separates a missing deployment from a failed status read', async () => {
  read.mockResolvedValue(merged);
  vi.mocked(deployRuns)
    .mockResolvedValueOnce([[]])
    .mockResolvedValueOnce([undefined]);
  const view = render(await DeployStatus({ prKey }));
  expect(screen.getByText(/No deploy recorded/)).toBeVisible();
  view.rerender(await DeployStatus({ prKey }));
  expect(screen.getByText(/Deployment history unavailable/)).toBeVisible();
});

it('adds a PR for a completed delivery without a reported URL only for admins', () => {
  const run = {
    runId: 'r1',
    pipeline: 'codex',
    state: 'finished' as const,
    createdAt: merged.mergedAt,
    updatedAt: merged.mergedAt,
    delivery: {
      repo,
      number: 42,
      baseRef: 'main',
      head: 'b'.repeat(40),
      runId: 'r1',
      observedAt: merged.mergedAt,
      state: 'complete' as const,
      mergeCommit,
    },
  };
  expect(deliveryRefs(run, false)).toEqual([]);
  expect(deliveryRefs(run, true)).toEqual([
    'https://github.com/' + repo + '/pull/42',
  ]);
  expect(
    deliveryRefs(
      { ...run, delivery: { ...run.delivery, state: 'waiting' } },
      true,
    ),
  ).toEqual([]);
});

it('keeps the newest ten distinct pull requests across repeated rounds', () => {
  const urls = Array.from(
    { length: 11 },
    (_, i) => 'https://github.com/' + repo + '/pull/' + (i + 1),
  );
  const pulls = recentPulls([
    ...urls,
    urls[0]?.replace('/agent-lcars/', '/Agent-Lcars/') +
      '#pullrequestreview-123',
    'https://example.org/report',
  ]);
  expect(pulls).toEqual([...urls.slice(2), urls[0]]);
});
