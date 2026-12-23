import type { ItemView } from '@agent-lcars/work/derive';
import { expect, it } from 'vitest';

import { homeLink } from './home-link';
import { pullRequest, requestText, uniquePullRequests } from './thread-history';
import { queueName, workQueue } from './work-queue';

const item: ItemView = {
  id: '01J5Z3K9QX8F0N2B4V6C8D1E3G',
  state: 'parked',
  spec: {
    title: 'Review storage',
    description: 'Which option fits?',
    pipeline: 'claude',
    target: { repo: 'jlapenna/agent-lcars' },
  },
  origin: { principal: 'user:jlapenna', channel: 'api' },
  createdAt: '2026-08-26T10:00:00.000Z',
  updatedAt: '2026-08-26T10:05:00.000Z',
  runs: [],
  sessions: [],
};

it('shows reviewable items before active work, with recent questions first', () => {
  const items: ItemView[] = [
    { ...item, state: 'running' },
    { ...item, state: 'failed', updatedAt: item.createdAt },
    item,
    { ...item, state: 'done' },
  ];
  expect(
    workQueue(items, 'all').map((group) =>
      group.rows.map((entry) => entry.label),
    ),
  ).toEqual([
    ['Waiting for input', 'Run failed'],
    ['In progress'],
    ['Completed'],
  ]);
  expect(workQueue(items, 'review').map((group) => group.key)).toEqual([
    'review',
  ]);
  expect(workQueue([item], 'active')).toEqual([]);
});

it('keeps the scope when opening a task or stepping through a group', () => {
  expect(homeLink('owner/a', 'review', 'abc')).toBe(
    '/work?repo=owner%2Fa&queue=review&focus=abc',
  );
  expect(homeLink(undefined, queueName('unknown'))).toBe('/work');
});

it('recognizes only GitHub PRs among result references', () => {
  expect(pullRequest('https://github.com/o/r/pull/2?view=files')).toBe('o/r#2');
  for (const href of [
    'javascript:alert(1)',
    'https://github.com.evil.test/o/r/pull/2',
    'https://github.com/o/r/issues/2',
    'not a URL',
  ])
    expect(pullRequest(href)).toBeUndefined();
});

it('keeps the captured route out of the request while retaining authored headings', () => {
  const goal = 'Check latency.\n\n## Source context\n\nUse yesterday’s build.';
  expect(
    requestText(goal + '\n\n## Source context\n\n- Repository: `o/r`'),
  ).toBe(goal);
  expect(requestText(goal)).toBe(goal);
});

it('counts one delivery per repository and PR across review and comment links', () => {
  const pr = 'https://github.com/o/repo/pull/2';
  const other = 'https://github.com/o/other/pull/2';
  expect(
    uniquePullRequests([
      pr + '#pullrequestreview-123',
      other,
      pr,
      pr + '?view=files',
      pr.replace('/repo/', '/Repo/') + '#issuecomment-1',
      'javascript:alert(0)',
    ]),
  ).toEqual([pr, other]);
});
