import { describe, expect, it } from 'vitest';

import { parseSessionArchiveQuery } from '@/lib/session-archive';

import {
  cliSessionsArchiveHref,
  finishedRunsHref,
  matchesClaimedAgent,
  matchesCliSessionView,
  matchesFind,
  matchesRunView,
  parseRunViewFilters,
  pipelineForSessionAgent,
} from './run-view-filters';

const now = Date.parse('2026-10-13T12:00:00Z');
const run = {
  id: 'run-1',
  pipeline: 'claude' as const,
  displayTitle: 'Bound the session listing',
  repo: { owner: 'jlapenna', name: 'agent-lcars' },
  issueNumber: 2617,
  updatedAt: '2026-10-13T10:00:00Z',
};

describe('parseRunViewFilters', () => {
  it('keeps known values and ignores the rest', () => {
    expect(
      parseRunViewFilters({ agent: 'codex', window: '24h', q: ' oom ' }),
    ).toEqual({ agent: 'codex', window: '24h', q: 'oom' });
    expect(
      parseRunViewFilters({ agent: 'robot', window: '3d', q: '  ' }),
    ).toEqual({ agent: undefined, window: undefined, q: undefined });
  });

  it('takes the first of a repeated parameter instead of throwing', () => {
    expect(
      parseRunViewFilters({ q: ['oom', 'leak'], agent: ['codex', 'x'] }),
    ).toEqual({ agent: 'codex', window: undefined, q: 'oom' });
  });
});

describe('matchesClaimedAgent', () => {
  it('prefers the authoritative spec pipeline over labels', () => {
    expect(matchesClaimedAgent({ labels: [] }, 'codex', 'codex')).toBe(true);
    expect(
      matchesClaimedAgent({ labels: ['agent:claude'] }, 'codex', 'claude'),
    ).toBe(false);
    expect(
      matchesClaimedAgent({ labels: ['agent:claude'] }, undefined, 'claude'),
    ).toBe(true);
    expect(matchesClaimedAgent({ labels: [] }, undefined, undefined)).toBe(
      true,
    );
  });
});

describe('matchesRunView', () => {
  it('narrows by agent and by find over title, anchor and run id', () => {
    const opts = { finished: false, now };
    expect(matchesRunView(run, { agent: 'codex' }, opts)).toBe(false);
    expect(matchesRunView(run, { agent: 'claude' }, opts)).toBe(true);
    expect(matchesRunView(run, { q: 'agent-lcars#2617' }, opts)).toBe(true);
    expect(matchesRunView(run, { q: 'SESSION' }, opts)).toBe(true);
    expect(matchesRunView(run, { q: 'run-1' }, opts)).toBe(true);
    expect(matchesRunView(run, { q: 'homelab' }, opts)).toBe(false);
    expect(
      matchesRunView(
        run,
        { q: 'renamed' },
        { ...opts, shownTitle: 'Renamed issue title' },
      ),
    ).toBe(true);
  });

  it('applies the window to finished runs only', () => {
    expect(matchesRunView(run, { window: '1h' }, { finished: true, now })).toBe(
      false,
    );
    expect(
      matchesRunView(run, { window: '24h' }, { finished: true, now }),
    ).toBe(true);
    expect(
      matchesRunView(run, { window: '1h' }, { finished: false, now }),
    ).toBe(true);
  });
});

describe('matchesFind', () => {
  it('matches everything without a query and is case-insensitive', () => {
    expect(matchesFind(['Anything'], undefined)).toBe(true);
    expect(matchesFind(['Fix OOM', undefined], 'oom')).toBe(true);
    expect(matchesFind(['Fix OOM'], 'leak')).toBe(false);
  });
});

describe('matchesCliSessionView', () => {
  it('maps the dispatch agent to its CLI adapter and finds by title', () => {
    const session = {
      agent: 'claude-code' as const,
      sessionId: 's-1',
      title: 'Console restyle',
    };
    expect(matchesCliSessionView(session, { agent: 'claude' })).toBe(true);
    expect(matchesCliSessionView(session, { agent: 'codex' })).toBe(false);
    expect(matchesCliSessionView(session, { q: 'restyle' })).toBe(true);
    expect(matchesCliSessionView(session, { q: 'deploy' })).toBe(false);
  });
});

describe('finishedRunsHref', () => {
  it('opens Sessions in the same scope, naming the agent as Sessions does', () => {
    expect(finishedRunsHref(undefined, {})).toBe('/sessions');
    const href = finishedRunsHref('jlapenna/agent-lcars', {
      agent: 'claude',
      window: '24h',
      q: 'oom',
    });
    const url = new URL(href, 'https://console.example');
    expect(url.pathname).toBe('/sessions');
    expect(
      parseSessionArchiveQuery(Object.fromEntries(url.searchParams)),
    ).toMatchObject({
      repo: { owner: 'jlapenna', name: 'agent-lcars' },
      agent: 'claude-code',
    });
    expect(url.searchParams.get('q')).toBe('oom');
    // The finished runs' own window, so a 24h count opens a 24h list.
    expect(url.searchParams.get('window')).toBe('24h');
  });
});

describe('pipelineForSessionAgent', () => {
  it('maps a CLI adapter back to its dispatch pipeline', () => {
    expect(pipelineForSessionAgent('claude-code')).toBe('claude');
    expect(pipelineForSessionAgent('antigravity')).toBe('agy');
    expect(pipelineForSessionAgent('codex')).toBe('codex');
  });
});

describe('cliSessionsArchiveHref', () => {
  it.each([
    ['claude', 'claude-code'],
    ['codex', 'codex'],
    ['opencode', 'opencode'],
    ['agy', 'antigravity'],
    [undefined, undefined],
  ] as const)(
    'preserves the Bridge agent filter %s in the archive',
    (pipeline, agent) => {
      const href = cliSessionsArchiveHref('jlapenna/agent-lcars', pipeline);
      const url = new URL(href, 'https://console.example');
      const query = parseSessionArchiveQuery(
        Object.fromEntries(url.searchParams),
      );

      expect(url.pathname).toBe('/sessions');
      expect(query).toMatchObject({
        source: 'cli',
        repo: { owner: 'jlapenna', name: 'agent-lcars' },
      });
      expect(query.agent).toBe(agent);
    },
  );
});
