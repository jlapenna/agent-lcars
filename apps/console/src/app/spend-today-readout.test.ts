import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getSessionArchive } from '../lib/session-archive';
import {
  loadSpendTodayReadout,
  SPEND_READ_FAILED,
} from './spend-today-readout';

vi.mock('../lib/session-archive', () => ({
  getSessionArchive: vi.fn(),
  parseSessionArchiveQuery: vi.fn((query: unknown) => query),
}));

describe('loadSpendTodayReadout', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("reads today's archive in the page's repository and reports its spend", async () => {
    vi.mocked(getSessionArchive).mockResolvedValue({
      spend: { coverageLimited: false },
      spendByRepository: {
        todayUsd: 38.42,
        todayByHourUsd: [1, 2],
        todayEstimated: false,
      },
    } as unknown as Awaited<ReturnType<typeof getSessionArchive>>);
    const result = await loadSpendTodayReadout('a/repo');
    expect(getSessionArchive).toHaveBeenCalledWith(
      expect.objectContaining({ days: '1', repo: 'a/repo' }),
      { includeSpend: true },
    );
    expect(result.readout).toMatchObject({
      id: 'spend',
      value: '$38.42',
      detail: 'since 00:00 UTC · no daily budget',
    });
    expect(result.warnings).toEqual([]);
  });

  it('shows a failed archive read as unavailable and says why', async () => {
    vi.mocked(getSessionArchive).mockRejectedValue(new Error('down'));
    const result = await loadSpendTodayReadout();
    expect(result.readout.value).toBe('—');
    expect(result.warnings).toEqual([SPEND_READ_FAILED]);
  });
});
