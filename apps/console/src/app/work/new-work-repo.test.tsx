import { describe, expect, it, vi } from 'vitest';

import type { ConsolePageSpec, ConsolePageView } from '../console-page';
import IssuesPage from './issues/page';
import WorkPage from './page';

vi.mock('../console-page', () => ({
  consolePage: (spec: unknown) => spec,
}));
vi.mock('@/lib/github-client', () => {
  const repo = { owner: 'example', repo: 'second' };
  const repoKey = () => 'example/second';
  return {
    getWatchedRepos: () => [repo],
    parseRepoFilterParam: (value?: string) =>
      value === repoKey() ? repo : undefined,
    repoKey,
  };
});
vi.mock('@/lib/work-grants', () => ({ loginCanCreateWork: () => true }));

async function utilitiesFor(
  page: unknown,
  searchParams: Record<string, string>,
): Promise<ConsolePageView['utilities']> {
  const spec = page as ConsolePageSpec<{ searchParams: unknown }>;
  const view = await spec.render({
    route: { searchParams: Promise.resolve(searchParams) },
    session: { user: { login: 'operator' }, expires: '' },
  });
  return view.utilities;
}

describe('New work on a repository-filtered page', () => {
  it.each([
    ['Work Home', WorkPage, {}],
    ['Items', WorkPage, { view: 'items' }],
    ['Issue sources', IssuesPage, {}],
  ])('preselects the filtered repository on %s', async (_, page, params) => {
    await expect(
      utilitiesFor(page, { ...params, repo: 'example/second' }),
    ).resolves.toMatchObject({ initialRepoKey: 'example/second' });
  });
});
