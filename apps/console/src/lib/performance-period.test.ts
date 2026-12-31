import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { loadPerformance, performanceView } from './console-views';
import type { Delivery } from './factory';

const reads = vi.hoisted(() => ({
  period: vi.fn(),
  archive: vi.fn(),
  trajectories: vi.fn(),
}));
vi.mock('./factory-store', () => ({ recentFactory: reads.period }));
vi.mock('./execution-trajectories-store', () => ({
  loadExecutionTrajectories: reads.trajectories,
}));
vi.mock('./session-archive', async (original) => ({
  ...(await original<typeof import('./session-archive')>()),
  getSessionArchive: reads.archive,
}));
beforeEach(() => reads.trajectories.mockResolvedValue(undefined));
afterEach(() => vi.resetAllMocks());

it('counts both complete weeks independently of the 500-row receipt list', async () => {
  const now = Date.now();
  const day = 86400000;
  const from = new Date(now - 14 * day).toISOString();
  const until = new Date(now).toISOString();
  const receipt: Delivery = {
    kind: 'delivery',
    at: new Date(now - day).toISOString(),
    state: 'verified',
    repo: 'owner/project',
    number: 1,
    head: 'a'.repeat(40),
    total: 1,
    passed: 1,
    first: true,
  };
  reads.period.mockResolvedValue({
    from,
    until,
    rows: [
      ...Array.from({ length: 501 }, (_, n) => ({ ...receipt, number: n + 1 })),
      { ...receipt, number: 999, at: new Date(now - 8 * day).toISOString() },
    ],
  });
  reads.archive.mockResolvedValue({
    warnings: [],
    spend: { deliverables: [] },
  });
  const result = await loadPerformance(now);
  expect(result?.rows).toHaveLength(500);
  expect(result?.receiptWindow).toEqual({
    from,
    until,
    complete: true,
    records: 502,
    listed: 500,
  });
  expect(result?.current).toMatchObject({
    deliveries: 501,
    verified: 501,
    firstVerified: 501,
    first: 100,
  });
  expect(result?.previous).toMatchObject({ deliveries: 1, verified: 1 });
});

it('withholds the whole period after a page read fails', async () => {
  reads.period.mockRejectedValue(new Error('second page unavailable'));
  expect(await loadPerformance(Date.now())).toBeUndefined();
  expect(reads.archive).not.toHaveBeenCalled();
  await expect(performanceView()).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
  });
});

it('keeps a failed trajectory read unavailable even when there are no Factory receipts', async () => {
  reads.period.mockResolvedValue({
    from: '2026-12-30T10:00:00.000Z',
    until: '2026-12-31T10:00:00.000Z',
    rows: [],
  });
  reads.archive.mockResolvedValue({
    rows: [],
    warnings: [],
    spend: { deliverables: [] },
  });
  reads.trajectories.mockRejectedValue(Error('run page unavailable'));
  const view = await performanceView();
  expect(view.warnings).toContain('Execution trajectories could not be read.');
  expect(view.data).toMatchObject({
    receiptWindow: { records: 0, complete: true },
  });
  expect(view.data.trajectories).toBeUndefined();
});

it('preserves known live-session rows and spend newer than the admission request clock', async () => {
  const now = Date.now();
  reads.period.mockResolvedValue({
    from: new Date(now - 14 * 86400000).toISOString(),
    until: new Date(now).toISOString(),
    rows: [
      {
        kind: 'delivery',
        repo: 'owner/project',
        number: 1,
        head: 'a'.repeat(40),
        at: new Date(now - 1000).toISOString(),
        state: 'verified',
        total: 1,
        passed: 1,
      },
    ],
  });
  const row = {
    sessionId: 'live',
    runId: 'run',
    lastActivityAt: new Date(now + 1000).toISOString(),
  };
  const price = {
    key: 'owner/project#1',
    url: 'https://github.com/owner/project/pull/1',
    status: 'merged',
    unpricedShares: 0,
    sessions: 1,
    estimatedCostUsd: 0,
    reportedCostUsd: 4.5,
  };
  reads.archive.mockImplementation(async (_query, options) => ({
    rows: options?.observedAt ? [] : [row],
    warnings: [],
    spend: { deliverables: options?.observedAt ? [] : [price] },
  }));
  reads.trajectories.mockImplementation(async ({ archive }) => ({
    sessions: { available: true, complete: true, joined: archive.rows.length },
  }));
  const result = await loadPerformance(now);
  expect(result?.trajectories?.sessions.joined).toBe(1);
  expect(result?.current.cost).toBe(4.5);
  expect(reads.archive).toHaveBeenCalledWith(
    { days: 14 },
    { includeSpend: true },
  );
});
