import { type Run } from '@agent-lcars/orchestrator';
import { expect, it, vi } from 'vitest';

import { readExecutionRuns } from './execution-trajectories-store';

vi.mock('./orchestrator-runtime', () => ({
  createOrchestratorRuntime: vi.fn(),
}));
const from = '2026-12-30T10:00:00.000Z';
const page = Array.from(
  { length: 500 },
  (_, i) =>
    ({ runId: `run${i}`, updatedAt: '2026-12-31T10:00:00.000Z' }) as Run,
);
it('reads every cursor page and does not confuse the display bound with completeness', async () => {
  const listRecentRuns = vi
    .fn()
    .mockResolvedValueOnce(page)
    .mockResolvedValueOnce([{ runId: 'last' }]);
  expect(await readExecutionRuns({ listRecentRuns }, from)).toHaveLength(501);
  expect(listRecentRuns.mock.calls[1]).toEqual([
    500,
    { updatedAt: page[499]!.updatedAt, runId: page[499]!.runId },
    from,
  ]);
});
it('rejects a failed later page or a non-advancing cursor instead of publishing partial totals', async () => {
  const failed = vi
    .fn()
    .mockResolvedValueOnce(page)
    .mockRejectedValueOnce(Error('unavailable'));
  await expect(
    readExecutionRuns({ listRecentRuns: failed }, from),
  ).rejects.toThrow('unavailable');
  await expect(
    readExecutionRuns(
      { listRecentRuns: vi.fn().mockResolvedValue(page) },
      from,
    ),
  ).rejects.toThrow('cursor did not advance');
});
