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
}));
vi.mock('@/lib/cli-sessions', () => ({ getCliSessions: mocks.cliSessions }));
vi.mock('@/lib/authoritative-task-state', () => ({
  readAuthoritativeTaskStates: mocks.taskStates,
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/work',
  useSearchParams: () => new URLSearchParams(),
}));

import { ClaimedIdleWorkSection, StoppedWorkSection } from './work-sections';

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

  it('renders nothing when no claim is idle', async () => {
    mocks.auth.mockResolvedValue(admin);
    mocks.queueItems.mockResolvedValue({ data: { items: [] } });
    mocks.activity.mockResolvedValue({ data: { liveRuns: [] } });
    mocks.cliSessions.mockResolvedValue({ sessions: [] });
    mocks.taskStates.mockResolvedValue({
      states: new Map(),
      unavailableTaskKeys: new Set(),
      warnings: [],
    });
    expect(await ClaimedIdleWorkSection({ query: {} })).toBeNull();
  });
});
