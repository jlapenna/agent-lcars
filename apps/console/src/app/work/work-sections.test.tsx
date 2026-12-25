import type { WorkSummary } from '@agent-lcars/work/derive';
import { MantineProvider } from '@mantine/core';
import { render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  context: vi.fn(),
  readStoppedWork: vi.fn(),
  queueItems: vi.fn(),
  activity: vi.fn(),
  cliSessions: vi.fn(),
  taskStates: vi.fn(),
}));

vi.mock('@/auth', () => ({ auth: mocks.auth }));
vi.mock('./context', () => ({ context: mocks.context }));
vi.mock('./stopped-work', () => ({ readStoppedWork: mocks.readStoppedWork }));
vi.mock('./actions', () => ({
  cancelItem: vi.fn(),
  redispatchItem: vi.fn(),
}));
vi.mock('@/lib/dashboard-data', () => ({
  getCachedQueueItems: mocks.queueItems,
  getCachedAgentActivity: mocks.activity,
  oldestFetchedAt: (...at: string[]) => [...at].sort()[0],
}));
vi.mock('@/lib/cli-sessions', () => ({ getCliSessions: mocks.cliSessions }));
vi.mock('@/lib/github-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/github-client')>()),
  // The one watched repository; any other `?repo=` scopes nothing.
  parseRepoFilterParam: (raw: string | undefined) =>
    raw === 'jlapenna/agent-lcars'
      ? { owner: 'jlapenna', name: 'agent-lcars' }
      : undefined,
}));
vi.mock('@/lib/authoritative-task-state', () => ({
  readAuthoritativeTaskStates: mocks.taskStates,
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/work',
  useSearchParams: () => new URLSearchParams(),
}));

import { LIVE_RUNS_UNAVAILABLE } from '@/lib/agent-activity';

import {
  CLAIMED_IDLE_UNAVAILABLE,
  claimedIdleMatchesState,
  ClaimedIdleWorkSection,
  hiddenByWorkListFilters,
  stoppedStateFilter,
  StoppedWorkSection,
} from './work-sections';

const admin = { user: { isAdmin: true, login: 'jlapenna' } };
const operator = { user: { isAdmin: false, login: 'operator' } };
const workOperator = { principal: { scopes: new Set(['work.operator']) } };

function stopped(id: string, title: string): WorkSummary {
  return {
    id,
    anchor: { workId: id },
    state: 'parked',
    spec: {
      title,
      description: 'Description',
      target: { repo: 'jlapenna/agent-lcars' },
      pipeline: 'claude',
    },
    origin: { channel: 'console', principal: 'github:jlapenna' },
    runs: [],
    createdAt: '2026-11-26T17:00:00.000Z',
    updatedAt: '2026-11-26T17:00:00.000Z',
  } as WorkSummary;
}

function show(element: ReactElement | null) {
  return render(<MantineProvider>{element}</MantineProvider>);
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
});

describe('StoppedWorkSection', () => {
  it('reads and renders nothing for a signed-in user who is not an admin', async () => {
    mocks.auth.mockResolvedValue(operator);
    mocks.context.mockResolvedValue(workOperator);
    expect(await StoppedWorkSection({ query: {}, sections: {} })).toBeNull();
    expect(mocks.context).not.toHaveBeenCalled();
    expect(mocks.readStoppedWork).not.toHaveBeenCalled();
  });

  it('reads and renders nothing for an admin without the work.operator grant', async () => {
    mocks.auth.mockResolvedValue(admin);
    mocks.context.mockResolvedValue({ principal: { scopes: new Set() } });
    expect(await StoppedWorkSection({ query: {}, sections: {} })).toBeNull();
    expect(mocks.readStoppedWork).not.toHaveBeenCalled();
  });

  it('lists stopped work with the Work filters, paging and a preview', async () => {
    mocks.auth.mockResolvedValue(admin);
    mocks.context.mockResolvedValue(workOperator);
    const cursor = { taskKey: 'work:01B', updatedAt: '2026-11-26T00:00:00Z' };
    mocks.readStoppedWork.mockResolvedValue({
      items: [
        stopped('01AAAAAAAAAAAAAAAAAAAAAAAA', 'Bound the session listing'),
        stopped('01BBBBBBBBBBBBBBBBBBBBBBBB', 'Unrelated'),
      ],
      hasMoreTasks: true,
      nextCursor: cursor,
    });
    show(
      await StoppedWorkSection({
        query: { repo: 'jlapenna/agent-lcars', q: 'session' },
        sections: { sel: 'parked:01AAAAAAAAAAAAAAAAAAAAAAAA' },
      }),
    );
    expect(mocks.readStoppedWork).toHaveBeenCalledWith(workOperator, {
      repo: 'jlapenna/agent-lcars',
      rawCursor: undefined,
    });
    const panel = screen.getByTestId('parked-work-panel');
    expect(panel).toHaveTextContent('Bound the session listing');
    expect(panel).not.toHaveTextContent('Unrelated');
    const older = new URL(
      screen
        .getByRole('link', { name: 'Older stopped work →' })
        .getAttribute('href')!,
      'https://console.example',
    );
    expect(older.pathname).toBe('/work');
    expect(older.searchParams.get('q')).toBe('session');
    expect(older.searchParams.get('stoppedCursor')).toBe(
      JSON.stringify(cursor),
    );
    expect(screen.getByTestId('bridge-detail')).toHaveTextContent(
      'Bound the session listing',
    );
    // The preview names the list it goes back to.
    expect(
      screen.getByRole('link', { name: '← Stopped work' }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('work-stopped-freshness')).toBeInTheDocument();
  });

  it('reads nothing when the Work state filter excludes stopped work', async () => {
    mocks.auth.mockResolvedValue(admin);
    mocks.context.mockResolvedValue(workOperator);
    for (const state of ['running', 'done', 'canceled']) {
      expect(
        await StoppedWorkSection({ query: { state }, sections: {} }),
      ).toBeNull();
    }
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.readStoppedWork).not.toHaveBeenCalled();
  });

  it('narrows to the stopped state the Work filter names', async () => {
    mocks.auth.mockResolvedValue(admin);
    mocks.context.mockResolvedValue(workOperator);
    mocks.readStoppedWork.mockResolvedValue({
      items: [
        stopped('01AAAAAAAAAAAAAAAAAAAAAAAA', 'Parked one'),
        {
          ...stopped('01BBBBBBBBBBBBBBBBBBBBBBBB', 'Failed one'),
          state: 'failed',
        },
      ],
      hasMoreTasks: false,
    });
    show(
      await StoppedWorkSection({ query: { state: 'failed' }, sections: {} }),
    );
    const panel = screen.getByTestId('parked-work-panel');
    expect(panel).toHaveTextContent('Failed one');
    expect(panel).not.toHaveTextContent('Parked one');
  });
});

describe('StoppedWorkSection scope', () => {
  it('scopes only by a watched repository and honours the Work window', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(
      Date.parse('2026-11-26T18:00:00.000Z'),
    );
    mocks.auth.mockResolvedValue(admin);
    mocks.context.mockResolvedValue(workOperator);
    mocks.readStoppedWork.mockResolvedValue({
      items: [
        stopped('01AAAAAAAAAAAAAAAAAAAAAAAA', 'Recent stop'),
        {
          ...stopped('01BBBBBBBBBBBBBBBBBBBBBBBB', 'Old stop'),
          updatedAt: '2026-11-01T00:00:00.000Z',
        },
      ],
      hasMoreTasks: false,
    });
    show(
      await StoppedWorkSection({
        query: { repo: 'someone/unwatched', window: '24h' },
        sections: {},
      }),
    );
    expect(mocks.readStoppedWork).toHaveBeenCalledWith(workOperator, {
      repo: undefined,
      rawCursor: undefined,
    });
    const panel = screen.getByTestId('parked-work-panel');
    expect(panel).toHaveTextContent('Recent stop');
    expect(panel).not.toHaveTextContent('Old stop');
    vi.restoreAllMocks();
  });
});

describe('claimedIdleMatchesState', () => {
  it('keeps claimed, idle work only under no state or running', () => {
    expect(claimedIdleMatchesState(undefined)).toBe(true);
    expect(claimedIdleMatchesState('running')).toBe(true);
    for (const state of ['done', 'parked', 'failed', 'canceled']) {
      expect(claimedIdleMatchesState(state)).toBe(false);
    }
  });
});

describe('stoppedStateFilter', () => {
  it('keeps stopped work for no state, parked or failed', () => {
    expect(stoppedStateFilter(undefined)).toBeUndefined();
    expect(stoppedStateFilter('')).toBeUndefined();
    expect(stoppedStateFilter('parked')).toBe('parked');
    expect(stoppedStateFilter('failed')).toBe('failed');
    expect(stoppedStateFilter('running')).toBe('excluded');
  });
});

describe('ClaimedIdleWorkSection', () => {
  it('reads and renders nothing for anyone but an admin', async () => {
    mocks.auth.mockResolvedValue(operator);
    expect(await ClaimedIdleWorkSection({ query: {} })).toBeNull();
    expect(mocks.queueItems).not.toHaveBeenCalled();
    expect(mocks.activity).not.toHaveBeenCalled();
    expect(mocks.taskStates).not.toHaveBeenCalled();
  });

  it('reads nothing under a Work state that excludes open work', async () => {
    mocks.auth.mockResolvedValue(admin);
    expect(
      await ClaimedIdleWorkSection({ query: { state: 'done' } }),
    ).toBeNull();
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.queueItems).not.toHaveBeenCalled();
  });

  it('renders nothing when no claim is idle', async () => {
    mocks.auth.mockResolvedValue(admin);
    mocks.queueItems.mockResolvedValue({
      data: { items: [] },
      fetchedAt: '2026-11-26T17:00:00.000Z',
    });
    mocks.activity.mockResolvedValue({
      data: { liveRuns: [], warnings: [] },
      fetchedAt: '2026-11-26T17:00:00.000Z',
    });
    mocks.cliSessions.mockResolvedValue({ sessions: [], warnings: [] });
    mocks.taskStates.mockResolvedValue({
      states: new Map(),
      unavailableTaskKeys: new Set(),
      warnings: [],
    });
    expect(await ClaimedIdleWorkSection({ query: {} })).toBeNull();
  });

  it('says which reads failed, so busy work is not taken for idle', async () => {
    mocks.auth.mockResolvedValue(admin);
    mocks.queueItems.mockResolvedValue({
      data: { items: [] },
      fetchedAt: '2026-11-26T17:00:00.000Z',
    });
    mocks.activity.mockResolvedValue({
      data: {
        liveRuns: [],
        warnings: [
          LIVE_RUNS_UNAVAILABLE,
          'Runner autoscaler status unavailable.',
        ],
      },
      fetchedAt: '2026-11-26T16:59:00.000Z',
    });
    mocks.cliSessions.mockResolvedValue({
      sessions: [],
      warnings: ['CLI session telemetry unavailable.'],
    });
    mocks.taskStates.mockResolvedValue({
      states: new Map(),
      unavailableTaskKeys: new Set(),
      warnings: [],
    });
    show(await ClaimedIdleWorkSection({ query: {} }));
    const warnings = screen
      .getAllByTestId('claimed-idle-warning')
      .map((warning) => warning.textContent);
    expect(warnings).toEqual([
      LIVE_RUNS_UNAVAILABLE,
      'CLI session telemetry unavailable.',
    ]);
    expect(
      screen.getByTestId('work-claimed-idle-freshness'),
    ).toBeInTheDocument();
    // Its size is unknown, not the rows that happened to read.
    expect(screen.getByTestId('claimed-idle-section')).toHaveTextContent('—');
  });

  it('keeps /work up with a warning when a read throws', async () => {
    mocks.auth.mockResolvedValue(admin);
    mocks.queueItems.mockRejectedValue(new Error('github down'));
    mocks.activity.mockResolvedValue({
      data: { liveRuns: [], warnings: [] },
      fetchedAt: '2026-11-26T16:59:00.000Z',
    });
    mocks.cliSessions.mockResolvedValue({ sessions: [], warnings: [] });
    show(await ClaimedIdleWorkSection({ query: {} }));
    expect(screen.getByTestId('claimed-idle-warning')).toHaveTextContent(
      CLAIMED_IDLE_UNAVAILABLE,
    );
    expect(screen.getByTestId('claimed-idle-section')).toHaveTextContent('—');
    expect(mocks.taskStates).not.toHaveBeenCalled();
  });
});

describe('Work list filters the sections cannot match', () => {
  it('hides both sections under activity or principal, before any read', async () => {
    mocks.auth.mockResolvedValue(admin);
    mocks.context.mockResolvedValue(workOperator);
    for (const query of [{ activity: 'events' }, { principal: 'github:x' }]) {
      expect(hiddenByWorkListFilters(query)).toBe(true);
      expect(await StoppedWorkSection({ query, sections: {} })).toBeNull();
      expect(await ClaimedIdleWorkSection({ query })).toBeNull();
    }
    expect(hiddenByWorkListFilters({ q: 'x' })).toBe(false);
    // All work narrows nothing, so the sections stay.
    expect(hiddenByWorkListFilters({ activity: 'all' })).toBe(false);
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.context).not.toHaveBeenCalled();
    expect(mocks.queueItems).not.toHaveBeenCalled();
  });
});
