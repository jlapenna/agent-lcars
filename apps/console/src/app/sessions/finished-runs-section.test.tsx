import { MantineProvider } from '@mantine/core';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import {
  type AgentRun,
  INVALID_TASK_METADATA,
  LIVE_RUNS_UNAVAILABLE,
  RECENT_RUNS_UNAVAILABLE,
} from '../../lib/agent-activity';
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
  olderOutcomesWithin,
} from './finished-runs-section';

const now = Date.parse('2026-11-26T18:00:00.000Z');

const href = vi.fn(
  ({
    window,
    outcomes,
    sel,
  }: {
    window?: string;
    outcomes?: unknown;
    sel?: string;
  }) => {
    const query = new URLSearchParams({
      ...(window ? { window } : {}),
      ...(outcomes ? { outcomes: 'next' } : {}),
      ...(sel ? { sel } : {}),
    });
    return query.size ? `/sessions?${query}` : '/sessions';
  },
);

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

const all: SessionArchiveQuery = { days: 14 };

describe('matchesFinishedRun', () => {
  it('applies the Sessions repository, agent, issue and find', () => {
    expect(matchesFinishedRun(run(), all, {}, now)).toBe(true);
    expect(
      matchesFinishedRun(
        run(),
        { ...all, repo: { owner: 'jlapenna', name: 'homelab' } },
        {},
        now,
      ),
    ).toBe(false);
    // Sessions names the CLI adapter; the run names its pipeline.
    expect(
      matchesFinishedRun(run(), { ...all, agent: 'claude-code' }, {}, now),
    ).toBe(true);
    expect(matchesFinishedRun(run(), { ...all, agent: 'codex' }, {}, now)).toBe(
      false,
    );
    // An adapter with no dispatch pipeline matches no finished run.
    expect(
      matchesFinishedRun(run(), { ...all, agent: 'gemini' }, {}, now),
    ).toBe(false);
    expect(matchesFinishedRun(run(), { ...all, issueNumber: 7 }, {}, now)).toBe(
      false,
    );
    expect(matchesFinishedRun(run(), all, { q: 'session' }, now)).toBe(true);
    expect(matchesFinishedRun(run(), all, { q: 'deploy' }, now)).toBe(false);
  });

  it("applies the section's own window, not the archive's days", () => {
    const old = run({ updatedAt: '2026-01-01T00:00:00.000Z' });
    // A run far older than the archive's 90-day cap is still listed by
    // default: the window is all.
    expect(matchesFinishedRun(old, { days: 1 }, {}, now)).toBe(true);
    expect(matchesFinishedRun(old, all, { window: '7d' }, now)).toBe(false);
    expect(matchesFinishedRun(run(), all, { window: '1h' }, now)).toBe(true);
  });
});

describe('olderOutcomesWithin', () => {
  const cursor = { updatedAt: '2026-11-26T10:00:00.000Z', runId: 'run-0' };

  it('keeps the history link while runs behind it can be in the window', () => {
    expect(olderOutcomesWithin(cursor, undefined, now)).toBe(cursor);
    expect(olderOutcomesWithin(cursor, '24h', now)).toBe(cursor);
  });

  it('drops it once every run behind it is older than the window', () => {
    expect(olderOutcomesWithin(cursor, '1h', now)).toBeUndefined();
    expect(olderOutcomesWithin(undefined, undefined, now)).toBeUndefined();
  });
});

describe('FinishedRunsSection', () => {
  it('omits finished runs from a CLI-only view without reading them', async () => {
    expect(
      await FinishedRunsSection({
        query: { ...all, source: 'cli' },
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
      fetchedAt: '2026-11-26T17:59:00.000Z',
    });
    mocks.runnerSessions.mockResolvedValue({
      sessionsByRunId: new Map(),
      warnings: [],
    });
    render(
      <MantineProvider>
        {await FinishedRunsSection({
          query: all,
          selectedKey: 'run:run-1',
          href,
        })}
      </MantineProvider>,
    );
    expect(screen.getByTestId('recent-outcomes')).toHaveTextContent(
      'Bound the session listing',
    );
    expect(screen.getByTestId('bridge-detail')).toBeInTheDocument();
    expect(href).toHaveBeenCalledWith({ window: undefined, outcomes: older });
    expect(href).toHaveBeenCalledWith({
      window: undefined,
      outcomes: undefined,
      sel: 'run:run-1',
    });
    expect(
      screen.getByRole('link', { name: 'Older outcomes →' }),
    ).toHaveAttribute('href', '/sessions?outcomes=next');
    // The preview names the list it returns to.
    expect(
      screen.getByRole('link', { name: '← Finished runs' }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('finished-runs-freshness')).toBeInTheDocument();
  });

  it("counts merges only in a repository's scope, leaving the fleet's to the frame", async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    mocks.activity.mockResolvedValue({
      data: { recentRuns: [run()], warnings: [] },
      fetchedAt: '2026-11-26T17:59:00.000Z',
    });
    mocks.runnerSessions.mockResolvedValue({
      sessionsByRunId: new Map(),
      warnings: [],
    });
    const { unmount } = render(
      <MantineProvider>
        {await FinishedRunsSection({ query: all, href })}
      </MantineProvider>,
    );
    // Fleet-wide, the rail's Merged · 24h is the same figure.
    expect(screen.getByTestId('recent-outcomes')).not.toHaveTextContent(
      'merged · 24h',
    );
    unmount();
    render(
      <MantineProvider>
        {await FinishedRunsSection({
          query: { ...all, repo: { owner: 'jlapenna', name: 'agent-lcars' } },
          href,
        })}
      </MantineProvider>,
    );
    expect(screen.getByTestId('recent-outcomes')).toHaveTextContent(
      '3 merged · 24h',
    );
  });

  it('offers every window, all included, and marks the current one', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    mocks.activity.mockResolvedValue({
      data: { recentRuns: [run()], warnings: [] },
      fetchedAt: '2026-11-26T17:59:00.000Z',
    });
    mocks.runnerSessions.mockResolvedValue({
      sessionsByRunId: new Map(),
      warnings: [],
    });
    render(
      <MantineProvider>
        {await FinishedRunsSection({ query: all, window: '24h', href })}
      </MantineProvider>,
    );
    const nav = screen.getByRole('navigation', {
      name: 'Finished runs window',
    });
    const links = within(nav).getAllByRole('link');
    expect(links.map((link) => link.textContent)).toEqual([
      '1h',
      '24h',
      '7d',
      'all',
    ]);
    expect(within(nav).getByRole('link', { name: 'all' })).toHaveAttribute(
      'href',
      '/sessions',
    );
    expect(within(nav).getByRole('link', { name: '24h' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('offers no older page when the history behind is outside the window', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    mocks.activity.mockResolvedValue({
      data: {
        recentRuns: [run()],
        olderOutcomes: { updatedAt: '2026-11-26T10:00:00.000Z', runId: 'r0' },
        warnings: [],
      },
      fetchedAt: '2026-11-26T17:59:00.000Z',
    });
    mocks.runnerSessions.mockResolvedValue({
      sessionsByRunId: new Map(),
      warnings: [],
    });
    render(
      <MantineProvider>
        {await FinishedRunsSection({ query: all, window: '1h', href })}
      </MantineProvider>,
    );
    expect(screen.queryByRole('link', { name: 'Older outcomes →' })).toBeNull();
  });

  it('keeps the panel with an unavailable count when the run read failed', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    mocks.activity.mockResolvedValue({
      data: { recentRuns: [], warnings: [RECENT_RUNS_UNAVAILABLE] },
      fetchedAt: '2026-11-26T17:59:00.000Z',
    });
    mocks.runnerSessions.mockResolvedValue({
      sessionsByRunId: new Map(),
      warnings: [],
    });
    render(
      <MantineProvider>
        {await FinishedRunsSection({ query: all, href })}
      </MantineProvider>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent(
      RECENT_RUNS_UNAVAILABLE,
    );
    expect(screen.getByTestId('recent-outcomes')).toHaveTextContent(
      'Finished runs unavailable.',
    );
  });

  it('keeps the panel unavailable when a read throws', async () => {
    mocks.activity.mockRejectedValue(new Error('firestore down'));
    render(
      <MantineProvider>
        {await FinishedRunsSection({ query: all, href })}
      </MantineProvider>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent(
      RECENT_RUNS_UNAVAILABLE,
    );
    expect(screen.getByTestId('recent-outcomes')).toHaveTextContent(
      'Finished runs unavailable.',
    );
  });

  it('keeps the invalid task metadata warning, not live-run warnings', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    mocks.activity.mockResolvedValue({
      data: {
        recentRuns: [],
        warnings: [INVALID_TASK_METADATA, LIVE_RUNS_UNAVAILABLE],
      },
      fetchedAt: '2026-11-26T17:59:00.000Z',
    });
    mocks.runnerSessions.mockResolvedValue({
      sessionsByRunId: new Map(),
      warnings: [],
    });
    render(
      <MantineProvider>
        {await FinishedRunsSection({ query: all, href })}
      </MantineProvider>,
    );
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(INVALID_TASK_METADATA);
    expect(alert).not.toHaveTextContent(LIVE_RUNS_UNAVAILABLE);
  });
});
