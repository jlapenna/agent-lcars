import { describe, expect, it, vi } from 'vitest';

const { redirect } = vi.hoisted(() => ({
  redirect: vi.fn((href: string) => {
    throw new Error(`NEXT_REDIRECT ${href}`);
  }),
}));
vi.mock('next/navigation', () => ({ redirect }));

import RetiredAgentsPage from './page';

describe('retired Agents route', () => {
  it('sends /agents to Bridge with its query', async () => {
    await expect(
      RetiredAgentsPage({
        searchParams: Promise.resolve({ repo: 'octo/app', sel: 'run:41' }),
      }),
    ).rejects.toThrow('NEXT_REDIRECT /?repo=octo%2Fapp&sel=run%3A41');
  });

  it('sends a bare /agents to /', async () => {
    await expect(
      RetiredAgentsPage({ searchParams: Promise.resolve({}) }),
    ).rejects.toThrow('NEXT_REDIRECT /');
  });
});
