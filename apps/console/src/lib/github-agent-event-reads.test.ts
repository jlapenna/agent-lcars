import { expect, it, vi } from 'vitest';

import { githubAgentEventReads } from './github-agent-event-intake';

const listForRef = vi.fn();
vi.mock('./github-client', () => ({
  getGithubClient: () => ({ rest: { checks: { listForRef } } }),
}));

it('preserves the reporting app slug so only Actions checks qualify for step lookup', async () => {
  const failure = { status: 'completed', conclusion: 'failure' };
  listForRef.mockResolvedValueOnce({
    data: {
      total_count: 2,
      check_runs: [
        { ...failure, id: 1, name: 'Scan', app: { slug: 'external' } },
        { ...failure, id: 2, name: 'Build', app: { slug: 'github-actions' } },
      ],
    },
  });

  const runs = await githubAgentEventReads.checkRuns(
    'example/project',
    'a'.repeat(40),
  );

  expect(runs).toMatchObject([
    { id: 1, app: 'external' },
    { id: 2, app: 'github-actions' },
  ]);
});
