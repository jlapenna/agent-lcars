// @vitest-environment node

import { after } from 'next/server';
import { beforeEach, expect, it, vi } from 'vitest';

import { getInboxDecisionSummary } from './inbox-decision-summary';
import { executeSummaries } from './inbox-summary-work';

const { drain } = vi.hoisted(() => ({ drain: vi.fn() }));
vi.mock('next/server', () => ({ after: vi.fn() }));
vi.mock('./human-needed-summary', () => ({
  handoffSummaryConfig: () => ({}),
}));
vi.mock('./orchestrator-runtime', () => ({
  createOrchestratorRuntime: () => ({ drain }),
}));
vi.mock('./inbox-summary-work', () => ({
  admitInboxSummary: async () => ({ pending: true }),
  executeSummaries: vi.fn(),
}));

/** Renders the cards, then runs what they scheduled for after the response. */
async function render(cards: number) {
  vi.mocked(after).mockClear();
  await Promise.all(
    Array.from({ length: cards }, (_, card) =>
      getInboxDecisionSummary(`card ${card}`, {}),
    ),
  );
  await Promise.all(
    vi
      .mocked(after)
      .mock.calls.map(([task]) => (task as () => Promise<void>)()),
  );
}

beforeEach(() => {
  drain.mockReset();
  vi.mocked(executeSummaries).mockReset();
});

it('runs one summary pass for all pending cards of a render', async () => {
  await render(50);
  expect(drain).toHaveBeenCalledTimes(1);
  expect(executeSummaries).toHaveBeenCalledTimes(1);

  await render(50);
  expect(executeSummaries).toHaveBeenCalledTimes(2);
});

it('runs again after a pass that failed', async () => {
  vi.mocked(executeSummaries).mockRejectedValueOnce(new Error('ABORTED'));
  await render(2);
  await render(2);
  expect(executeSummaries).toHaveBeenCalledTimes(2);
});
