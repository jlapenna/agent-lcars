import { describe, expect, it } from 'vitest';

import { DEFAULT_ARCHIVE_DAYS } from '../../lib/session-archive';
import { displayHref } from './display-href';

const query = {
  days: DEFAULT_ARCHIVE_DAYS,
  repo: { owner: 'jlapenna', name: 'agent-lcars' },
};

describe('displayHref', () => {
  it('keeps the finished runs window, page and preview on "Show all"', () => {
    const url = new URL(
      displayHref(query, {
        view: 'flat',
        filters: { q: 'oom' },
        showAll: true,
        window: '24h',
        outcomes: { updatedAt: '2026-11-26T18:00:00.000Z', runId: 'r1' },
        sel: 'run:r1',
      }),
      'https://console.example',
    );
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      repo: 'jlapenna/agent-lcars',
      view: 'flat',
      q: 'oom',
      show: 'all',
      window: '24h',
      sel: 'run:r1',
    });
    expect(url.searchParams.get('outcomes')).toBeTruthy();
  });

  it('keeps no page state on the cost ledger link', () => {
    expect(
      displayHref(query, {
        view: 'flat',
        path: '/costs',
        showAll: true,
        window: '24h',
        sel: 'run:r1',
      }),
    ).toBe('/costs?repo=jlapenna%2Fagent-lcars');
  });
});
