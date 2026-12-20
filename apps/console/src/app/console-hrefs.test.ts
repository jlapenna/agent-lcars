import { describe, expect, it } from 'vitest';

import { DEFAULT_ARCHIVE_DAYS } from '../lib/archive-window';
import { archiveHref, consoleNavigationHrefs } from './console-hrefs';

const repo = { owner: 'jlapenna', name: 'agent-lcars' };

describe('consoleNavigationHrefs', () => {
  it('keeps a page repository on every destination that filters by it', () => {
    expect(
      consoleNavigationHrefs({ repoFilter: 'jlapenna/agent-lcars' }),
    ).toEqual({
      deck: '/?repo=jlapenna%2Fagent-lcars',
      inbox: '/inbox?repo=jlapenna%2Fagent-lcars',
      agents: '/agents?repo=jlapenna%2Fagent-lcars',
      work: '/work?repo=jlapenna%2Fagent-lcars',
      sessions: '/sessions?repo=jlapenna%2Fagent-lcars',
      costs: '/costs?repo=jlapenna%2Fagent-lcars',
    });
  });

  it("keeps the ledger's repository and archive query from Costs", () => {
    const hrefs = consoleNavigationHrefs({
      repoFilter: 'jlapenna/agent-lcars',
      archiveQuery: { days: 7, repo, agent: 'claude' },
    });
    expect(hrefs).toMatchObject({
      deck: '/?repo=jlapenna%2Fagent-lcars',
      inbox: '/inbox?repo=jlapenna%2Fagent-lcars',
      work: '/work?repo=jlapenna%2Fagent-lcars',
      sessions: '/sessions?days=7&repo=jlapenna%2Fagent-lcars&agent=claude',
      costs: '/costs?days=7&repo=jlapenna%2Fagent-lcars&agent=claude',
    });
  });

  it('carries the archive query without a repository', () => {
    const hrefs = consoleNavigationHrefs({
      archiveQuery: { days: 7, source: 'cli', issueNumber: 12, q: 'fix' },
    });
    expect(hrefs).not.toHaveProperty('deck');
    expect(hrefs.sessions).toBe('/sessions?days=7&source=cli&issue=12&q=fix');
    expect(hrefs.costs).toBe('/costs?days=7&source=cli&issue=12&q=fix');
  });

  it('never scopes Shuttlebay, and links bare routes without scope', () => {
    expect(
      consoleNavigationHrefs({ repoFilter: 'jlapenna/agent-lcars' }),
    ).not.toHaveProperty('shuttlebay');
    expect(consoleNavigationHrefs({})).toEqual({});
  });
});

describe('archiveHref', () => {
  it("carries the archive query, the query's repository and extras", () => {
    expect(
      archiveHref({ days: 30, repo, agent: 'claude', q: 'fix' }, '/costs', {
        ledger: 'all',
      }),
    ).toBe(
      '/costs?days=30&repo=jlapenna%2Fagent-lcars&agent=claude&q=fix&ledger=all',
    );
  });

  it('links the bare path for the default window', () => {
    expect(archiveHref({ days: DEFAULT_ARCHIVE_DAYS }, '/costs/export')).toBe(
      '/costs/export',
    );
  });
});
