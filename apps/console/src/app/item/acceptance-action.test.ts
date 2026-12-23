import { expect, it, vi } from 'vitest';

import { inspectAcceptance } from './acceptance-action';

const f = vi.hoisted(() => ({
  admin: false,
  canCreate: true,
  merged: true,
  read: vi.fn(),
  head: 'a'.repeat(40),
}));
vi.mock('@/auth', () => ({
  auth: async () => ({ user: { login: 'operator', isAdmin: f.admin } }),
}));
vi.mock('@/lib/work-grants', () => ({
  resolvePrincipal: () => ({
    scopes: ['work.operator'],
    pipelines: f.canCreate ? ['codex'] : [],
  }),
}));
vi.mock('@/lib/github-app-tokens', () => ({ REPO_HEADER: 'x-repo' }));
vi.mock('@/lib/github-client', () => ({
  parseRepoFilterParam: (repo: string) =>
    repo === 'owner/app' ? { owner: 'owner', name: 'app' } : undefined,
  getGithubClient: () => ({
    paginate: async () => [],
    rest: {
      pulls: {
        listReviews: vi.fn(),
        get: async () => {
          f.read();
          return {
            data: {
              merged: f.merged,
              merged_at: '2026-12-20T18:23:00Z',
              head: { sha: f.head },
            },
          };
        },
      },
    },
  }),
}));
vi.mock('../work/actions', () => ({
  getItem: async () => [
    null,
    { runs: [{ delivery: { repo: 'owner/app', number: 7 } }] },
  ],
}));

it('requires a bound delivery or administrator before reading a watched PR', async () => {
  await expect(inspectAcceptance('owner/app', 7)).rejects.toThrow(
    'Unauthorized',
  );
  expect(await inspectAcceptance('owner/app', 8, 'work')).toBeNull();
  expect(f.read).not.toHaveBeenCalled();
  f.admin = true;
  expect(await inspectAcceptance('owner/unwatched', 7)).toBeNull();
  expect(f.read).not.toHaveBeenCalled();
});
it('uses one regression id across item and PR views only for admitted operators after merge', async () => {
  f.admin = true;
  const a = await inspectAcceptance('owner/app', 7, 'work');
  const b = await inspectAcceptance('owner/app', 7);
  expect(a?.regressionId).toMatch(/^[A-Z0-9]{26}$/u);
  expect(b?.regressionId).toBe(a?.regressionId);
  f.canCreate = false;
  expect(
    (await inspectAcceptance('owner/app', 7))?.regressionId,
  ).toBeUndefined();
  f.canCreate = true;
  f.merged = false;
  expect(
    (await inspectAcceptance('owner/app', 7))?.regressionId,
  ).toBeUndefined();
});
