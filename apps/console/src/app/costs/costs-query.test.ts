import { describe, expect, it } from 'vitest';

import { costsNavigationHrefs } from './costs-query';

describe('costsNavigationHrefs', () => {
  it("keeps the ledger's repository on Bridge, Inbox and Work for phones", () => {
    const hrefs = costsNavigationHrefs({
      days: 7,
      repo: { owner: 'jlapenna', name: 'agent-lcars' },
      agent: 'claude',
    });
    expect(hrefs).toMatchObject({
      deck: '/?repo=jlapenna%2Fagent-lcars',
      inbox: '/inbox?repo=jlapenna%2Fagent-lcars',
      work: '/work?repo=jlapenna%2Fagent-lcars',
      sessions: '/sessions?days=7&repo=jlapenna%2Fagent-lcars&agent=claude',
      costs: '/costs?days=7&repo=jlapenna%2Fagent-lcars&agent=claude',
    });
  });

  it('leaves the destinations unscoped without a repository', () => {
    const hrefs = costsNavigationHrefs({ days: 7 });
    expect(hrefs).not.toHaveProperty('deck');
    expect(hrefs.sessions).toBe('/sessions?days=7');
  });
});
