import { MantineProvider } from '@mantine/core';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { AgentRun } from '../../lib/agent-activity';
import type { SessionArchiveQuery } from '../../lib/session-archive';

const mocks = vi.hoisted(() => ({
  activity: vi.fn(),
  runnerSessions: vi.fn(),
}));
vi.mock('../../lib/dashboard-data', () => ({
  getCachedAgentActivity: mocks.activity,
}));
vi.mock('../../lib/runner-sessions', () => ({
  getRunnerSessionsByRunId: mocks.runnerSessions,
}));
vi.mock('../merged-last-day', () => ({
  MergedLastDay: () => '3 merged · 24h',
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/sessions',
  useSearchParams: () => new URLSearchParams(),
}));

import {
  FinishedRunsSection,
  matchesFinishedRun,
} from './finished-runs-section';

const now = Date.parse('2026-11-26T18:00:00.000Z');

function run(overrides: Partial<AgentRun> = {}): AgentRun {
  return {
    id: 'run-1',
    repo: { owner: 'jlapenna', name: 'agent-lcars' },
    pipeline: 'claude',
    status: 'completed',
    conclusion: 'success',
    url: 'https://github.com/jlapenna/agent-lcars/actions/runs/1',
    displayTitle: '#42: Bound the session listing',
    issueNumber: 42,
    createdAt: '2026-11-26T17:00:00.000Z',
    updatedAt: '2026-11-26T17:30:00.000Z',
    elapsedSeconds: 300,
    ...overrides,
  } as AgentRun;
}

const week: SessionArchiveQuery = { days: 7 };

describe('matchesFinishedRun', () => {
  it('applies the Sessions repository, agent, issue, window and find', () => {
    expect(matchesFinishedRun(run(), week, undefined, now)).toBe(true);
    expect(
      matchesFinishedRun(
        run(),
        { ...week, repo: { owner: 'jlapenna', name: 'homelab' } },
        undefined,
        now,
      ),
    ).toBe(false);
    // Sessions names the CLI adapter; the run names its pipeline.
    expect(
      matchesFinishedRun(run(), { ...week, agent: 'claude-code' }, '', now),
    ).toBe(true);
    expect(
      matchesFinishedRun(run(), { ...week, agent: 'codex' }, undefined, now),
    ).toBe(false);
    // An adapter with no dispatch pipeline matches no finished run.
    expect(
      matchesFinishedRun(run(), { ...week, agent: 'gemini' }, undefined, now),
    ).toBe(false);
    expect(
      matchesFinishedRun(run(), { ...week, issueNumber: 7 }, undefined, now),
    ).toBe(false);
    expect(
      matchesFinishedRun(
        run({ updatedAt: '2026-11-01T00:00:00.000Z' }),
        week,
        undefined,
        now,
      ),
    ).toBe(false);
    expect(matchesFinishedRun(run(), week, 'session', now)).toBe(true);
    expect(matchesFinishedRun(run(), week, 'deploy', now)).toBe(false);
  });
});

describe('FinishedRunsSection', () => {
  it('omits finished runs from a CLI-only view without reading them', async () => {
    expect(
      await FinishedRunsSection({
        query: { ...week, source: 'cli' },
        href: () => '/sessions',
      }),
    ).toBeNull();
    expect(mocks.activity).not.toHaveBeenCalled();
  });

  it('previews a run with no session in ?sel= and pages the history', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const older = { updatedAt: '2026-11-26T10:00:00.000Z', runId: 'run-0' };
    mocks.activity.mockResolvedValue({
      data: { recentRuns: [run()], olderOutcomes: older, warnings: [] },
    });
    mocks.runnerSessions.mockResolvedValue({
      sessionsByRunId: new Map(),
      warnings: [],
    });
    const href = vi.fn(
      ({ outcomes, sel }: { outcomes?: unknown; sel?: string }) =>
        `/sessions?${new URLSearchParams({
          ...(outcomes ? { outcomes: 'next' } : {}),
          ...(sel ? { sel } : {}),
        })}`,
    );
    render(
      <MantineProvider>
        {await FinishedRunsSection({
          query: week,
          selectedKey: 'run:run-1',
          href,
        })}
      </MantineProvider>,
    );
    expect(screen.getByTestId('recent-outcomes')).toHaveTextContent(
      'Bound the session listing',
    );
    expect(screen.getByTestId('bridge-detail')).toBeInTheDocument();
    expect(href).toHaveBeenCalledWith({ outcomes: older });
    expect(href).toHaveBeenCalledWith({
      outcomes: undefined,
      sel: 'run:run-1',
    });
    expect(
      screen.getByRole('link', { name: 'Older outcomes →' }),
    ).toHaveAttribute('href', '/sessions?outcomes=next');
  });
});
