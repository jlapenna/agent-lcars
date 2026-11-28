import { describe, expect, it } from 'vitest';

import { filterSessionsForRepo } from './session-repo-filter';
import type { WatchedRepo } from './watched-repo';

interface Session {
  id: string;
  repo?: WatchedRepo;
  relatedRepos?: WatchedRepo[];
}

const sprinkles: WatchedRepo = {
  owner: 'supersprinklesracing',
  name: 'sprinkles',
};

const homelab: WatchedRepo = {
  owner: 'jlapenna',
  name: 'homelab',
};

const sessions: Session[] = [
  { id: 'host-scoped-cli' },
  { id: 'sprinkles-session', repo: sprinkles },
  { id: 'homelab-session', repo: homelab },
];

describe('filterSessionsForRepo', () => {
  it('keeps valid repo-less host-scoped sessions without a repository filter', () => {
    expect(filterSessionsForRepo(sessions, undefined)).toEqual(sessions);
  });

  it('excludes repo-less sessions when a repository filter is selected', () => {
    expect(filterSessionsForRepo(sessions, sprinkles)).toEqual([
      { id: 'sprinkles-session', repo: sprinkles },
    ]);
  });

  it('keeps a repo-less session that names the filtered repository in its allowlisted deliverables', () => {
    const related: Session[] = [
      { id: 'host-scoped', relatedRepos: [sprinkles] },
      { id: 'host-scoped-other', relatedRepos: [homelab] },
      { id: 'host-scoped-none' },
    ];
    expect(filterSessionsForRepo(related, sprinkles)).toEqual([
      { id: 'host-scoped', relatedRepos: [sprinkles] },
    ]);
  });

  it('shows the real repo session and a repo-less session naming it together, without duplicating', () => {
    const mixed: Session[] = [
      { id: 'checked-out', repo: homelab },
      { id: 'host-named-homelab', relatedRepos: [homelab] },
    ];
    expect(filterSessionsForRepo(mixed, homelab)).toEqual(mixed);
  });
});
