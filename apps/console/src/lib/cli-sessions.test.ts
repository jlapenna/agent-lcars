import type { CliSessionDoc } from '@agent-lcars/telemetry';
import { listSessionDocs } from '@agent-lcars/telemetry/server';
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';

import {
  getCliSessions,
  getPullRequestAuthorSessions,
  OWNER_WINDOW_HOURS,
  sessionAuthoredPullRequest,
} from './cli-sessions';

/** The former render cap; tests read past it to prove nothing is dropped. */
const FORMER_CAP = 20;

const MAX_LIST_LIMIT = 200;

vi.mock('@agent-lcars/telemetry/server', () => ({
  getAgentTelemetryReaderFirestore: vi.fn(),
  listSessionDocs: vi.fn(),
  MAX_LIST_LIMIT: 200,
}));

const minutesAgo = (minutes: number) =>
  new Date(Date.now() - minutes * 60 * 1000).toISOString();

function makeCliDoc(overrides: Partial<CliSessionDoc> = {}): CliSessionDoc {
  return {
    sessionId: 'session-1',
    source: 'cli',
    agent: 'claude-code',
    liveness: 'live',
    startedAt: minutesAgo(10),
    lastActivityAt: minutesAgo(1),
    turns: 3,
    toolCallCounts: {},
    tokens: {
      inputTokens: 1000,
      outputTokens: 200,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    },
    deliverables: { prNumbers: [], commitShas: [] },
    repo: { owner: 'supersprinklesracing', name: 'sprinkles' },
    host: 'joes-workstation',
    branch: 'feat/agent-lcars-cli-sessions',
    ...overrides,
  };
}

describe('getCliSessions', () => {
  afterEach(() => vi.resetAllMocks());

  it('passes a lastActivityAt cutoff to the store instead of listing everything', async () => {
    (listSessionDocs as Mock).mockResolvedValue([]);

    await getCliSessions();

    expect(listSessionDocs).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ activeSince: expect.any(String) }),
    );
    const { activeSince } = (listSessionDocs as Mock).mock.calls[0][1];
    const cutoffAgeHours =
      (Date.now() - new Date(activeSince).getTime()) / (60 * 60 * 1000);
    expect(cutoffAgeHours).toBeCloseTo(24, 1);
  });

  it('reads uncapped CLI activity for fleet totals and discloses a full page', async () => {
    (listSessionDocs as Mock).mockResolvedValue(
      Array.from({ length: FORMER_CAP + 9 }, (_, index) =>
        makeCliDoc({ sessionId: `s-${index}` }),
      ),
    );
    const result = await getCliSessions({ exhaustive: true });
    expect(result.sessions).toHaveLength(FORMER_CAP + 9);
    expect(result.warnings).toEqual([]);
    expect(listSessionDocs).toHaveBeenCalledWith(undefined, {
      source: 'cli',
      limit: MAX_LIST_LIMIT,
      activeSince: expect.any(String),
    });
    const { activeSince } = (listSessionDocs as Mock).mock.calls[0][1];
    expect((Date.now() - Date.parse(activeSince)) / 3_600_000).toBeCloseTo(
      OWNER_WINDOW_HOURS,
      1,
    );
    (listSessionDocs as Mock).mockResolvedValue(
      Array.from({ length: MAX_LIST_LIMIT }, (_, index) =>
        makeCliDoc({ sessionId: `s-${index}` }),
      ),
    );
    expect((await getCliSessions({ exhaustive: true })).warnings).toEqual([
      `CLI session listing hit the ${MAX_LIST_LIMIT}-session page limit and may be incomplete.`,
    ]);
  });

  it('does not infer a PR from any active session branch', async () => {
    (listSessionDocs as Mock).mockResolvedValue([
      makeCliDoc({ sessionId: 'session-a', branch: 'feat/alpha' }),
      makeCliDoc({
        sessionId: 'session-b',
        repo: undefined,
        branch: 'feat/repo-less',
        lastActivityAt: minutesAgo(2),
      }),
    ]);

    const { sessions, warnings } = await getCliSessions();

    expect(sessions.map((session) => session.pr)).toEqual([
      undefined,
      undefined,
    ]);
    expect(warnings).toEqual([]);
  });

  const paneOf = (sessions: { sessionId: string; herdrPaneId?: string }[]) =>
    Object.fromEntries(
      sessions.map((session) => [session.sessionId, session.herdrPaneId]),
    );

  it('leaves a pane with the session most recently seen in it', async () => {
    (listSessionDocs as Mock).mockResolvedValue([
      // Died in t36 without recording its end; still idle for an hour.
      makeCliDoc({
        sessionId: 'old-in-t36',
        host: 'pike',
        herdrPaneId: 't36',
        lastActivityAt: minutesAgo(30),
      }),
      makeCliDoc({
        sessionId: 'now-in-t36',
        host: 'pike',
        herdrPaneId: 't36',
        lastActivityAt: minutesAgo(1),
      }),
      // The same address on another host is another pane.
      makeCliDoc({
        sessionId: 'laptop-t36',
        host: 'laptop',
        herdrPaneId: 't36',
        lastActivityAt: minutesAgo(20),
      }),
      makeCliDoc({
        sessionId: 'pike-t2j',
        host: 'pike',
        herdrPaneId: 't2j',
        lastActivityAt: minutesAgo(40),
      }),
    ]);

    const { sessions } = await getCliSessions();

    expect(paneOf(sessions)).toEqual({
      'now-in-t36': 't36',
      'laptop-t36': 't36',
      'old-in-t36': undefined,
      'pike-t2j': 't2j',
    });
  });

  it('gives the pane to a session resumed a moment ago, before it takes a turn', async () => {
    (listSessionDocs as Mock).mockResolvedValue([
      // Crashed in t36 half an hour ago: more recent activity, but gone.
      makeCliDoc({
        sessionId: 'crashed',
        host: 'pike',
        herdrPaneId: 't36',
        liveness: 'idle',
        lastActivityAt: minutesAgo(30),
        observedAt: minutesAgo(30),
      }),
      // Last turn three hours ago, started again in t36 just now.
      makeCliDoc({
        sessionId: 'resumed',
        host: 'pike',
        herdrPaneId: 't36',
        liveness: 'live',
        startedAt: minutesAgo(240),
        lastActivityAt: minutesAgo(180),
        observedAt: minutesAgo(0),
      }),
    ]);

    const { sessions } = await getCliSessions();

    expect(paneOf(sessions)).toEqual({ resumed: 't36', crashed: undefined });
    expect(
      sessions.find((session) => session.sessionId === 'resumed')?.liveness,
    ).toBe('live');
  });

  it('does not hand the link back when the newer session left cleanly', async () => {
    (listSessionDocs as Mock).mockResolvedValue([
      makeCliDoc({
        sessionId: 'crashed-earlier',
        host: 'pike',
        herdrPaneId: 't36',
        liveness: 'idle',
        lastActivityAt: minutesAgo(40),
      }),
      // Ran in t36 afterwards and recorded its end; the stored pane stays.
      makeCliDoc({
        sessionId: 'ended-cleanly',
        host: 'pike',
        herdrPaneId: 't36',
        liveness: 'ended',
        lastActivityAt: minutesAgo(10),
      }),
    ]);

    const { sessions } = await getCliSessions();

    // Neither: the pane's last occupant has left, and the earlier one is
    // not in it.
    expect(paneOf(sessions)).toEqual({
      'ended-cleanly': undefined,
      'crashed-earlier': undefined,
    });
  });

  it('uses the transcript-recorded PR when its repository is recorded', async () => {
    (listSessionDocs as Mock).mockResolvedValue([
      makeCliDoc({ deliverables: { prNumbers: [2650, 2662], commitShas: [] } }),
    ]);

    const { sessions } = await getCliSessions();

    expect(sessions[0].pr).toEqual({
      number: 2662,
      url: 'https://github.com/supersprinklesracing/sprinkles/pull/2662',
    });
  });

  it('does not fabricate a deliverable PR link for a legacy repo-less session', async () => {
    (listSessionDocs as Mock).mockResolvedValue([
      makeCliDoc({
        repo: undefined,
        branch: undefined,
        deliverables: { prNumbers: [270], commitShas: [] },
      }),
    ]);

    const { sessions } = await getCliSessions();

    expect(sessions[0].pr).toBeUndefined();
  });

  it('uses the persisted explicit agent', async () => {
    (listSessionDocs as Mock).mockResolvedValue([
      makeCliDoc({ sessionId: 'claude-session', agent: 'claude-code' }),
      makeCliDoc({ sessionId: 'opencode-session', agent: 'opencode' }),
    ]);

    const { sessions } = await getCliSessions();

    expect(
      sessions.find((session) => session.sessionId === 'claude-session')?.agent,
    ).toBe('claude-code');
    expect(
      sessions.find((session) => session.sessionId === 'opencode-session')
        ?.agent,
    ).toBe('opencode');
  });

  it('carries what a blocked session waits for and why a turn failed', async () => {
    const blocked = { reason: 'question', since: minutesAgo(90) } as const;
    const stopFailure = { reason: 'rate_limit', at: minutesAgo(30) } as const;
    (listSessionDocs as Mock).mockResolvedValue([
      makeCliDoc({
        sessionId: 'waiting',
        liveness: 'blocked',
        blocked,
        lastActivityAt: minutesAgo(90),
      }),
      makeCliDoc({
        sessionId: 'failed',
        liveness: 'idle',
        stopFailure,
        lastActivityAt: minutesAgo(30),
      }),
    ]);

    const { sessions } = await getCliSessions();

    expect(sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sessionId: 'waiting',
          liveness: 'blocked',
          blocked,
        }),
        expect.objectContaining({
          sessionId: 'failed',
          liveness: 'idle',
          stopFailure,
        }),
      ]),
    );
  });

  it('keeps liveness independent of a transcript-recorded PR', async () => {
    (listSessionDocs as Mock).mockResolvedValue([
      makeCliDoc({
        liveness: 'idle',
        lastActivityAt: minutesAgo(42),
        deliverables: { prNumbers: [2843], commitShas: [] },
      }),
      makeCliDoc({
        sessionId: 'ended',
        liveness: 'ended',
        lastActivityAt: minutesAgo(120),
        deliverables: { prNumbers: [2843], commitShas: [] },
      }),
    ]);

    const { sessions } = await getCliSessions();

    expect(
      sessions.find((session) => session.sessionId === 'session-1')?.liveness,
    ).toBe('idle');
    expect(
      sessions.find((session) => session.sessionId === 'ended')?.liveness,
    ).toBe('ended');
  });

  it('recomputes liveness from activity recency instead of trusting stored liveness', async () => {
    (listSessionDocs as Mock).mockResolvedValue([
      makeCliDoc({ sessionId: 'mislabeled', liveness: 'ended' }),
      makeCliDoc({
        sessionId: 'frozen',
        liveness: 'live',
        lastActivityAt: minutesAgo(120),
      }),
    ]);

    const { sessions } = await getCliSessions();
    const byId = new Map(
      sessions.map((session) => [session.sessionId, session.liveness]),
    );
    expect(byId.get('mislabeled')).toBe('live');
    expect(byId.get('frozen')).toBe('ended');
  });

  it('keeps every CLI session in the window and discloses a full store page', async () => {
    const docs = [
      ...Array.from({ length: FORMER_CAP + 5 }, (_, index) =>
        makeCliDoc({
          sessionId: `ended-${index}`,
          liveness: 'ended',
          lastActivityAt: minutesAgo(61 + index),
        }),
      ),
      makeCliDoc({ sessionId: 'live-tail', lastActivityAt: minutesAgo(2) }),
    ];
    (listSessionDocs as Mock).mockResolvedValue(docs);

    const { sessions, warnings } = await getCliSessions();

    expect(sessions).toHaveLength(FORMER_CAP + 6);
    expect(sessions[0]?.sessionId).toBe('live-tail');
    expect(warnings).toEqual([]);
    expect(listSessionDocs).toHaveBeenCalledWith(undefined, {
      source: 'cli',
      limit: MAX_LIST_LIMIT,
      activeSince: expect.any(String),
    });

    (listSessionDocs as Mock).mockResolvedValue(
      Array.from({ length: MAX_LIST_LIMIT }, (_, index) =>
        makeCliDoc({ sessionId: `s-${index}` }),
      ),
    );
    expect((await getCliSessions()).warnings).toEqual([
      `CLI session listing hit the ${MAX_LIST_LIMIT}-session page limit and may be incomplete.`,
    ]);
  });

  const REPO = { owner: 'jlapenna', name: 'agent-lcars' };

  it("reads one repository's CLI docs over the wider window, uncapped, complete under the limit", async () => {
    (listSessionDocs as Mock).mockResolvedValue(
      Array.from({ length: FORMER_CAP + 5 }, (_, index) =>
        makeCliDoc({ sessionId: `live-${index}`, repo: REPO }),
      ),
    );

    const { sessions, warnings } = await getCliSessions({ repo: REPO });

    expect(sessions).toHaveLength(FORMER_CAP + 5);
    expect(warnings).toEqual([]);
    // A canonical lowercase spelling needs exactly one query.
    expect(listSessionDocs).toHaveBeenCalledTimes(1);
    const options = (listSessionDocs as Mock).mock.calls[0][1];
    // Exactly the indexed shape: source + repo equality, lastActivityAt cutoff.
    expect(Object.keys(options).sort()).toEqual([
      'activeSince',
      'limit',
      'repo',
      'source',
    ]);
    expect(options).toMatchObject({
      source: 'cli',
      repo: REPO,
      limit: MAX_LIST_LIMIT,
    });
    const windowHours =
      (Date.now() - new Date(options.activeSince).getTime()) / 3_600_000;
    expect(windowHours).toBeCloseTo(OWNER_WINDOW_HOURS, 1);
  });

  it('also reads the lowercase spelling of a mixed-case repository and merges by session', async () => {
    (listSessionDocs as Mock).mockImplementation(
      async (_db: unknown, options: { repo: { owner: string } }) =>
        options.repo.owner === 'JLapenna'
          ? [makeCliDoc({ sessionId: 'mixed', repo: options.repo })]
          : [
              makeCliDoc({ sessionId: 'lower', repo: REPO }),
              makeCliDoc({ sessionId: 'mixed', repo: REPO }),
            ],
    );

    const { sessions, warnings } = await getCliSessions({
      repo: { owner: 'JLapenna', name: 'Agent-LCARS' },
    });

    expect(
      (listSessionDocs as Mock).mock.calls.map(([, options]) => options.repo),
    ).toEqual([{ owner: 'JLapenna', name: 'Agent-LCARS' }, REPO]);
    expect(sessions.map((session) => session.sessionId).sort()).toEqual([
      'lower',
      'mixed',
    ]);
    expect(warnings).toEqual([]);
  });

  it('warns when a repository read fills the store page', async () => {
    (listSessionDocs as Mock).mockResolvedValue(
      Array.from({ length: MAX_LIST_LIMIT }, (_, index) =>
        makeCliDoc({ sessionId: `live-${index}`, repo: REPO }),
      ),
    );

    const { warnings } = await getCliSessions({ repo: REPO });

    expect(warnings).toEqual([
      `CLI session listing hit the ${MAX_LIST_LIMIT}-session page limit and may be incomplete.`,
    ]);
  });

  it('passes through status, artifacts, and cost-weighted tokens', async () => {
    const statusUpdatedAt = minutesAgo(40);
    (listSessionDocs as Mock).mockResolvedValue([
      makeCliDoc({
        status: 'waiting on CI for #1247',
        statusUpdatedAt,
        artifacts: ['report.md', 'chart.png'],
        tokens: {
          inputTokens: 1000,
          outputTokens: 200,
          cacheCreationTokens: 300,
          cacheReadTokens: 50_000,
        },
      }),
    ]);

    const { sessions } = await getCliSessions();

    expect(sessions[0]).toMatchObject({
      status: 'waiting on CI for #1247',
      statusUpdatedAt,
      artifacts: ['report.md', 'chart.png'],
      totalTokens: 6575,
    });
  });

  it('filters non-CLI sessions and degrades cleanly when the store fails', async () => {
    (listSessionDocs as Mock).mockResolvedValue([
      makeCliDoc(),
      makeCliDoc({
        sessionId: 'runner-1',
        source: 'issue-agent',
        liveness: 'ended',
      }),
    ]);
    expect((await getCliSessions()).sessions).toHaveLength(1);

    (listSessionDocs as Mock).mockRejectedValue(new Error('boom'));
    await expect(getCliSessions()).resolves.toEqual({
      sessions: [],
      warnings: ['CLI sessions unavailable (agent-telemetry store failed).'],
    });
  });

  it('surfaces the repos a host-scoped session names through allowlisted deliverable refs', async () => {
    (listSessionDocs as Mock).mockResolvedValue([
      makeCliDoc({
        sessionId: 'host-1',
        repo: undefined,
        deliverables: {
          prNumbers: [],
          commitShas: [],
          qualifiedPRs: [
            { repo: { owner: 'jlapenna', name: 'wedding' }, number: 121 },
          ],
          publicationCandidates: [
            // The same repository, spelled as another PR URL carried it: the
            // refs are deduplicated case-insensitively, keeping the first.
            { repo: { owner: 'JLapenna', name: 'Wedding' }, number: 122 },
            { repo: { owner: 'jlapenna', name: 'agent-lcars' }, number: 1 },
          ],
        },
      }),
    ]);
    const { sessions } = await getCliSessions();
    expect(sessions[0]?.relatedRepos).toEqual([
      { owner: 'jlapenna', name: 'wedding' },
      { owner: 'jlapenna', name: 'agent-lcars' },
    ]);
  });

  it('omits relatedRepos when a host-scoped session names no repository', async () => {
    (listSessionDocs as Mock).mockResolvedValue([
      makeCliDoc({ sessionId: 'host-2', repo: undefined }),
    ]);
    const { sessions } = await getCliSessions();
    expect(sessions[0]).not.toHaveProperty('relatedRepos');
  });
});

describe('sessionAuthoredPullRequest', () => {
  const pr = {
    repo: 'jlapenna/homelab',
    number: 4398,
    commits: ['859d491c1553a8326a159bd838ca660734820022'],
    claudeSessions: ['session_01AUTHOR'],
  };
  const deliverables = (
    over: Partial<CliSessionDoc['deliverables']> = {},
  ): Pick<CliSessionDoc, 'deliverables'> => ({
    deliverables: { prNumbers: [], commitShas: [], ...over },
  });

  it.each([
    ['the pull request names it', { claudeSessionId: 'session_01AUTHOR' }],
    ['it recorded one of the commits', { commitShas: ['0000000', '859D491'] }],
    [
      'it recorded publishing it',
      {
        qualifiedPRs: [
          { repo: { owner: 'JLapenna', name: 'homelab' }, number: 4398 },
        ],
      },
    ],
  ])('matches a session when %s', (_, over) => {
    expect(sessionAuthoredPullRequest(deliverables(over), pr)).toBe(true);
  });

  it.each([
    ['another session', { claudeSessionId: 'session_01OTHER' }],
    ['another commit', { commitShas: ['59d491c'] }],
    // Not an abbreviated SHA: it would prefix-match every commit.
    ['a malformed recorded commit', { commitShas: ['', '859d4', '859d49z'] }],
    [
      'only a publication candidate',
      {
        publicationCandidates: [
          { repo: { owner: 'jlapenna', name: 'homelab' }, number: 4398 },
        ],
      },
    ],
    // A bare number says nothing about the repository it belongs to.
    ['the same number, unqualified', { prNumbers: [4398] }],
    [
      'the same number in another repository',
      {
        qualifiedPRs: [
          { repo: { owner: 'jlapenna', name: 'agent-lcars' }, number: 4398 },
        ],
      },
    ],
  ])('does not match %s', (_, over) => {
    expect(sessionAuthoredPullRequest(deliverables(over), pr)).toBe(false);
  });
});

describe('getPullRequestAuthorSessions', () => {
  const pr = {
    repo: 'jlapenna/agent-lcars',
    number: 3866,
    commits: ['d6be1dbc00000000000000000000000000000000'],
    claudeSessions: ['session_01AUTHOR'],
  };

  it('reads every repository and lists the authors under the pull request', async () => {
    (listSessionDocs as Mock).mockResolvedValue([
      // The author runs in another repository's primary checkout and has
      // opened a newer pull request there since.
      makeCliDoc({
        sessionId: 'author',
        repo: { owner: 'jlapenna', name: 'homelab' },
        branch: 'main',
        deliverables: {
          prNumbers: [3866, 4399],
          commitShas: [],
          claudeSessionId: 'session_01AUTHOR',
        },
      }),
      makeCliDoc({ sessionId: 'bystander' }),
    ]);
    const { sessions, warnings } = await getPullRequestAuthorSessions(pr);
    expect(listSessionDocs).toHaveBeenCalledTimes(1);
    expect((listSessionDocs as Mock).mock.calls[0][1]).toMatchObject({
      source: 'cli',
    });
    expect((listSessionDocs as Mock).mock.calls[0][1].repo).toBeUndefined();
    expect(sessions).toMatchObject([
      {
        sessionId: 'author',
        liveness: 'live',
        branch: 'main',
        pr: {
          number: 3866,
          url: 'https://github.com/jlapenna/agent-lcars/pull/3866',
        },
      },
    ]);
    expect(warnings).toEqual([]);
  });

  it('reports a failed read as a warning', async () => {
    (listSessionDocs as Mock).mockRejectedValue(new Error('firestore down'));
    await expect(getPullRequestAuthorSessions(pr)).resolves.toEqual({
      sessions: [],
      warnings: ['CLI sessions unavailable (agent-telemetry store failed).'],
    });
  });
});
