import { describe, expect, it } from 'vitest';

import { consoleNavigationHrefs } from './console-hrefs';

const repo = { owner: 'jlapenna', name: 'agent-lcars' };

describe('consoleNavigationHrefs', () => {
  it('keeps a page repository on every destination that filters by it', () => {
    expect(
      consoleNavigationHrefs({ repoFilter: 'jlapenna/agent-lcars' }),
    ).toEqual({
      deck: '/?repo=jlapenna%2Fagent-lcars',
      inbox: '/inbox?repo=jlapenna%2Fagent-lcars',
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
