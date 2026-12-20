import { describe, expect, it, vi } from 'vitest';

const { redirect } = vi.hoisted(() => ({
  redirect: vi.fn((href: string) => {
    throw new Error(`NEXT_REDIRECT ${href}`);
  }),
}));
vi.mock('next/navigation', () => ({ redirect }));

import RetiredJobCredentialsPage from './jobs/credentials/page';
import RetiredJobsPage from './jobs/page';
import {
  retiredBridgeStoppedWorkHref,
  retiredRouteHref,
} from './retired-route';

describe('retiredRouteHref', () => {
  it('keeps every query value, repeated keys included', () => {
    expect(
      retiredRouteHref('/work/jobs', {
        repo: 'octo/app',
        tag: ['a', 'b'],
        empty: undefined,
      }),
    ).toBe('/work/jobs?repo=octo%2Fapp&tag=a&tag=b');
  });

  it('adds no query string when there is none', () => {
    expect(retiredRouteHref('/work/jobs', {})).toBe('/work/jobs');
  });
});

describe('retired Jobs routes', () => {
  it('sends /jobs to /work/jobs with its query', async () => {
    await expect(
      RetiredJobsPage({ searchParams: Promise.resolve({ q: 'audit' }) }),
    ).rejects.toThrow('NEXT_REDIRECT /work/jobs?q=audit');
  });

  it('sends /jobs/credentials to /work/jobs/credentials', async () => {
    await expect(
      RetiredJobCredentialsPage({ searchParams: Promise.resolve({}) }),
    ).rejects.toThrow('NEXT_REDIRECT /work/jobs/credentials');
  });
});

describe('retiredBridgeStoppedWorkHref', () => {
  it('opens a stopped-work page and preview on Work, keeping scope', () => {
    const cursor = JSON.stringify({ updatedAt: 'x', taskKey: 'work:1' });
    const href = retiredBridgeStoppedWorkHref({
      repo: 'octo/app',
      agent: 'claude',
      q: 'flaky',
      stoppedCursor: cursor,
      sel: 'parked:work:01',
    });
    const url = new URL(href ?? '', 'https://console.test');
    expect(url.pathname).toBe('/work');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      repo: 'octo/app',
      agent: 'claude',
      q: 'flaky',
      stoppedCursor: cursor,
      sel: 'parked:work:01',
    });
  });

  it('moves a stopped-work preview alone', () => {
    expect(retiredBridgeStoppedWorkHref({ sel: 'parked:work:01' })).toBe(
      '/work?sel=parked%3Awork%3A01',
    );
  });

  it('moves a stopped-work page with no selection', () => {
    expect(retiredBridgeStoppedWorkHref({ stoppedCursor: 'c' })).toBe(
      '/work?stoppedCursor=c',
    );
  });

  it('keeps a run or session preview on Bridge, ignoring its stale cursor', () => {
    expect(
      retiredBridgeStoppedWorkHref({ sel: 'run:abc', stoppedCursor: 'c' }),
    ).toBeUndefined();
    expect(
      retiredBridgeStoppedWorkHref({ sel: 'session:s1', stoppedCursor: 'c' }),
    ).toBeUndefined();
  });

  it('leaves every other Bridge address alone', () => {
    expect(retiredBridgeStoppedWorkHref({ sel: 'run:r1' })).toBeUndefined();
    expect(retiredBridgeStoppedWorkHref({ repo: 'octo/app' })).toBeUndefined();
  });
});
