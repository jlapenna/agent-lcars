import { beforeEach, describe, expect, it, vi } from 'vitest';

const { redirect, auth, activity } = vi.hoisted(() => ({
  redirect: vi.fn((href: string) => {
    throw new Error(`NEXT_REDIRECT ${href}`);
  }),
  auth: vi.fn(),
  activity: vi.fn(),
}));
vi.mock('next/navigation', () => ({ redirect }));
vi.mock('../../auth', () => ({ auth }));
vi.mock('../../lib/dashboard-data', () => ({
  getCachedAgentActivity: activity,
}));
vi.mock('../nav-suspense', () => ({ NavSuspense: () => null }));
vi.mock('../page-loading', () => ({ NavPageLoading: () => null }));

import type { ReactElement } from 'react';

import { LIVE_RUNS_UNAVAILABLE } from '../../lib/agent-activity';
import RetiredAgentsPage from './page';

type Element = ReactElement<Record<string, unknown>>;

/** Renders the page's redirect, inside its NavSuspense boundary. */
function visit(
  searchParams: Promise<Record<string, string>>,
): Promise<unknown> {
  const boundary = RetiredAgentsPage({ searchParams }) as Element;
  const redirector = boundary.props['children'] as Element;
  return (redirector.type as (props: unknown) => Promise<unknown>)(
    redirector.props,
  );
}

describe('retired Agents route', () => {
  beforeEach(() => {
    auth.mockResolvedValue({ user: { isAdmin: true } });
    activity.mockResolvedValue({
      data: { liveRuns: [{ id: 'live-run' }], warnings: [] },
    });
  });

  it('sends /agents to Bridge with its query', async () => {
    await expect(
      visit(Promise.resolve({ repo: 'octo/app', agent: 'codex' })),
    ).rejects.toThrow('NEXT_REDIRECT /?repo=octo%2Fapp&agent=codex');
    expect(activity).not.toHaveBeenCalled();
  });

  it('shows the Bridge skeleton while the redirect waits', () => {
    const boundary = RetiredAgentsPage({
      searchParams: Promise.resolve({}),
    }) as Element;
    const fallback = boundary.props['fallback'] as Element;
    expect(fallback.props).toMatchObject({ current: 'deck', title: 'Bridge' });
  });

  it('sends a bare /agents to /', async () => {
    await expect(visit(Promise.resolve({}))).rejects.toThrow('NEXT_REDIRECT /');
  });

  it('reads the live runs for a selection saved with finished-run state', async () => {
    await expect(
      visit(
        Promise.resolve({
          sel: 'run:live-run',
          window: '24h',
          outcomes: 'abc',
        }),
      ),
    ).rejects.toThrow('NEXT_REDIRECT /?sel=run%3Alive-run');
    expect(activity).toHaveBeenCalled();
  });

  it('sends its finished-run history to Sessions', async () => {
    await expect(
      visit(Promise.resolve({ outcomes: 'abc', window: '24h' })),
    ).rejects.toThrow('NEXT_REDIRECT /sessions?window=24h&outcomes=abc');
    expect(activity).not.toHaveBeenCalled();
  });

  it('places a selected run by whether it is still live', async () => {
    await expect(
      visit(Promise.resolve({ sel: 'run:finished-run' })),
    ).rejects.toThrow('NEXT_REDIRECT /sessions?sel=run%3Afinished-run');
    await expect(
      visit(Promise.resolve({ sel: 'run:live-run' })),
    ).rejects.toThrow('NEXT_REDIRECT /?sel=run%3Alive-run');
  });

  it('keeps a run on Bridge when the live-runs read failed', async () => {
    activity.mockResolvedValue({
      data: { liveRuns: [], warnings: [LIVE_RUNS_UNAVAILABLE] },
    });
    await expect(
      visit(Promise.resolve({ sel: 'run:live-run' })),
    ).rejects.toThrow('NEXT_REDIRECT /?sel=run%3Alive-run');
  });

  it('keeps a run on Bridge when the live-runs read throws', async () => {
    activity.mockRejectedValue(new Error('firestore down'));
    await expect(
      visit(Promise.resolve({ sel: 'run:finished-run' })),
    ).rejects.toThrow('NEXT_REDIRECT /?sel=run%3Afinished-run');
  });

  it('reads nothing for a login that could open neither page', async () => {
    auth.mockResolvedValue({ user: { isAdmin: false } });
    activity.mockClear();
    await expect(
      visit(Promise.resolve({ sel: 'run:finished-run' })),
    ).rejects.toThrow('NEXT_REDIRECT /?sel=run%3Afinished-run');
    expect(activity).not.toHaveBeenCalled();
  });
});
