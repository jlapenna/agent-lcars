import { describe, expect, it, vi } from 'vitest';

const { redirect } = vi.hoisted(() => ({
  redirect: vi.fn((href: string) => {
    throw new Error(`NEXT_REDIRECT ${href}`);
  }),
}));
vi.mock('next/navigation', () => ({ redirect }));

import RetiredJobCredentialsPage from './jobs/credentials/page';
import RetiredJobsPage from './jobs/page';
import { retiredRouteHref } from './retired-route';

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
