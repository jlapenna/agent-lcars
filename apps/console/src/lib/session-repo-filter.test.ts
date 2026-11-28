import { describe, expect, it } from 'vitest';

import {
  countHiddenHostSessions,
  filterSessionsForRepo,
} from './session-repo-filter';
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

/** The same repository as `homelab`, spelled the way a transcript's PR URL or a
 * git remote carried it rather than the console's configured canonical form. */
const homelabOtherCase: WatchedRepo = {
  owner: 'JLapenna',
  name: 'HomeLab',
};

/** `sprinkles` in the other spelling, for the case-insensitive read. */
const sprinklesOtherCase: WatchedRepo = {
  owner: 'SuperSprinklesRacing',
  name: 'Sprinkles',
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

  it('keeps a session whose persisted repository differs from the filter only in case', () => {
    const spelled: Session[] = [
      { id: 'checked-out', repo: homelabOtherCase },
      { id: 'host-named', relatedRepos: [homelabOtherCase] },
      { id: 'other', repo: sprinkles },
    ];
    expect(filterSessionsForRepo(spelled, homelab)).toEqual([
      { id: 'checked-out', repo: homelabOtherCase },
      { id: 'host-named', relatedRepos: [homelabOtherCase] },
    ]);
  });

  it('keeps a session checked out to another repository out even when it names the filtered one', () => {
    // `relatedRepos` is visibility, not attribution: a session the host
    // attributed to some repository is placed by that repository alone.
    const mixed: Session[] = [
      { id: 'checked-out-elsewhere', repo: homelab, relatedRepos: [sprinkles] },
      { id: 'host-scoped', relatedRepos: [sprinkles] },
    ];
    expect(filterSessionsForRepo(mixed, sprinkles)).toEqual([
      { id: 'host-scoped', relatedRepos: [sprinkles] },
    ]);
  });
});

describe('countHiddenHostSessions', () => {
  it('counts nothing when no repository filter is selected', () => {
    expect(countHiddenHostSessions(sessions, undefined)).toBe(0);
  });

  it('counts only the sessions that name no repository, never another repository sessions', () => {
    // A repository scope hides all of these, but only the repo-less ones are
    // host-scoped; counting the rest would state something false.
    const mixed: Session[] = [
      { id: 'host-scoped' },
      { id: 'host-scoped-2' },
      { id: 'other-repo', repo: homelab },
      { id: 'this-repo', repo: sprinkles },
    ];
    expect(countHiddenHostSessions(mixed, sprinkles)).toBe(2);
  });

  it('does not count a host session the repository filter keeps through its deliverables', () => {
    const mixed: Session[] = [
      { id: 'kept', relatedRepos: [sprinkles] },
      { id: 'kept-other-case', relatedRepos: [sprinklesOtherCase] },
      { id: 'hidden-other-repo', relatedRepos: [homelab] },
      { id: 'hidden-none' },
    ];
    expect(countHiddenHostSessions(mixed, sprinkles)).toBe(2);
  });
});
