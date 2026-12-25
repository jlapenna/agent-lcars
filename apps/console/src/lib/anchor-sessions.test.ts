// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';

import { pullRequestAuthorship, readAnchorSessions } from './anchor-sessions';
import type { CliSession } from './cli-sessions';
import { MemoryHandoffStore } from './handoff-store';

const REPO = 'jlapenna/homelab';
const ANCHOR = { repo: REPO, issue: 4398 };
const T0 = '2026-12-06T19:35:00.000Z';
const OID = '859d491c1553a8326a159bd838ca660734820022';

function session(over: Partial<CliSession> = {}): CliSession {
  return {
    sessionId: 'author',
    liveness: 'live',
    agent: 'claude-code',
    repo: { owner: 'jlapenna', name: 'homelab' },
    branch: 'main',
    turns: 1,
    totalTokens: 0,
    startedAt: T0,
    lastActivityAt: T0,
    ...over,
  };
}

describe('pullRequestAuthorship', () => {
  it('reads the sessions named by commit trailers and the description link', () => {
    expect(
      pullRequestAuthorship(ANCHOR, {
        body: 'Summary\r\n\r\n🤖 Generated with Claude Code\r\n\r\nhttps://claude.ai/code/session_01BODY\r\n',
        commits: [
          {
            oid: OID,
            message:
              'Move the root\n\nCo-Authored-By: Claude <noreply@anthropic.com>\nClaude-Session: https://claude.ai/code/session_01AUTHOR',
          },
          // A remediation push: no trailer, and it does not unname the author.
          { oid: 'b'.repeat(40), message: 'Address review' },
          { oid: 'c'.repeat(40) },
          {
            oid: 'd'.repeat(40),
            message:
              'Rework\n\nClaude-Session: https://claude.ai/code/session_01AUTHOR\n',
          },
        ],
      }),
    ).toEqual({
      repo: REPO,
      number: 4398,
      commits: [OID, 'b'.repeat(40), 'c'.repeat(40), 'd'.repeat(40)],
      claudeSessions: ['session_01AUTHOR', 'session_01BODY'],
    });
  });

  it('ignores a session link that is not a line of its own', () => {
    expect(
      pullRequestAuthorship(ANCHOR, {
        body: 'See https://claude.ai/code/session_01QUOTED for the discussion.',
        commits: [
          {
            oid: OID,
            message:
              'Quote "Claude-Session: https://claude.ai/code/session_01QUOTED" in docs\n\nhttps://claude.ai/code/session_01BARE',
          },
        ],
      }).claudeSessions,
    ).toEqual([]);
  });
});

describe('readAnchorSessions', () => {
  const authorship = pullRequestAuthorship(ANCHOR, {
    commits: [{ oid: OID }],
  });
  const reads = (sessions: CliSession[], authors: CliSession[] = []) => ({
    cliSessions: async () => ({ sessions, warnings: ['telemetry'] }),
    pullRequestAuthors: vi.fn(async () => ({
      sessions: authors,
      warnings: ['telemetry'],
    })),
  });

  it('finds the author in any checkout, beside sessions telemetry references (#3906)', async () => {
    const elsewhere = session({
      sessionId: 'elsewhere',
      repo: { owner: 'jlapenna', name: 'agent-lcars' },
      pr: { number: 4398, url: `https://github.com/${REPO}/pull/4398` },
    });
    const referencing = session({
      sessionId: 'referencing',
      pr: { number: 4398, url: 'u' },
      lastActivityAt: '2026-12-06T19:00:00.000Z',
    });
    const read = reads(
      [referencing, session({ sessionId: 'other', pr: undefined })],
      [elsewhere, { ...referencing, pr: elsewhere.pr }],
    );
    const found = await readAnchorSessions(read, ANCHOR, { authorship });
    expect(read.pullRequestAuthors).toHaveBeenCalledWith(authorship);
    // Newest first; a session both reads return is listed once, as an author.
    expect(found.sessions).toEqual([
      elsewhere,
      { ...referencing, pr: elsewhere.pr },
    ]);
    expect(found.warnings).toEqual(['telemetry']);
  });

  it('reads no authors for an anchor without authorship', async () => {
    const read = reads([], [session()]);
    expect((await readAnchorSessions(read, ANCHOR)).sessions).toEqual([]);
    expect(read.pullRequestAuthors).not.toHaveBeenCalled();
  });

  it('applies the caller’s extra match and works without an author read', async () => {
    const onHead = session({ branch: 'tf-supersprinklesracing-root' });
    const found = await readAnchorSessions(
      { cliSessions: async () => ({ sessions: [onHead], warnings: [] }) },
      ANCHOR,
      {
        authorship,
        alsoMatches: (candidate) =>
          candidate.branch === 'tf-supersprinklesracing-root',
      },
    );
    expect(found.sessions).toEqual([onHead]);
  });
});

describe('readAnchorSessions with handoff records', () => {
  const SHA = 'e'.repeat(40);
  const authorship = pullRequestAuthorship(ANCHOR, {
    commits: [{ oid: OID }, { oid: SHA }],
  });
  const author = session({
    pr: { number: 4398, url: `https://github.com/${REPO}/pull/4398` },
  });
  const record = (over: object = {}) => ({
    anchor: { kind: 'github' as const, ...ANCHOR },
    to: 'fleet' as const,
    sessionId: 'author',
    host: 'pike',
    agent: 'claude-code',
    by: 'github:operator',
    at: T0,
    ...over,
  });
  async function read(
    records: ReturnType<typeof record>[],
    {
      telemetry = [author],
      byId = {} as Record<string, CliSession>,
      headBranch = undefined as string | undefined,
    } = {},
  ) {
    const handoffs = new MemoryHandoffStore();
    for (const each of records) await handoffs.put(each, undefined);
    const cliSession = vi.fn(async (id: string) => byId[id]);
    const found = await readAnchorSessions(
      {
        cliSessions: async () => ({ sessions: telemetry, warnings: [] }),
        handoffs,
        cliSession,
      },
      ANCHOR,
      { authorship, headBranch },
    );
    return { ids: found.sessions.map((each) => each.sessionId), cliSession };
  }

  it('counts the author when there is no record', async () => {
    expect((await read([])).ids).toEqual(['author']);
  });

  it('drops the session that gave the anchor to the fleet, and only it', async () => {
    const other = session({ sessionId: 'other', pr: author.pr });
    expect(
      (await read([record()], { telemetry: [author, other] })).ids,
    ).toEqual(['other']);
  });

  it('drops a session from a pull request that holds the commit it handed off', async () => {
    const issue = { kind: 'github' as const, repo: REPO, issue: 4000 };
    expect((await read([record({ anchor: issue, sha: SHA })])).ids).toEqual([]);
    // Native Work handed off with that commit covers the pull request too.
    const work = { kind: 'work' as const, id: '01JZ8Q5T7W3N4R6V8X0A2C4E6G' };
    expect((await read([record({ anchor: work, sha: SHA })])).ids).toEqual([]);
    expect(
      (await read([record({ anchor: issue, sha: 'f'.repeat(40) })])).ids,
    ).toEqual(['author']);
  });

  it('drops a session from the pull request of the branch it handed off, in that repository only', async () => {
    const issue = { kind: 'github' as const, repo: REPO, issue: 4000 };
    const given = record({ anchor: issue, branch: 'fix/root' });
    expect((await read([given], { headBranch: 'fix/root' })).ids).toEqual([]);
    expect((await read([given], { headBranch: 'fix/other' })).ids).toEqual([
      'author',
    ]);
    expect((await read([given])).ids).toEqual(['author']);
    const elsewhere = record({
      anchor: { ...issue, repo: 'jlapenna/agent-lcars' },
      branch: 'fix/root',
    });
    expect((await read([elsewhere], { headBranch: 'fix/root' })).ids).toEqual([
      'author',
    ]);
  });

  it('keeps a takeover record out of the release: only a fleet record releases', async () => {
    const issue = { kind: 'github' as const, repo: REPO, issue: 4000 };
    expect(
      (await read([record({ anchor: issue, to: 'session', sha: SHA })])).ids,
    ).toEqual(['author']);
  });

  it('counts the session that took the anchor over, whatever it references', async () => {
    const taker = session({ sessionId: 'taker', branch: 'elsewhere' });
    const taken = record({ to: 'session', sessionId: 'taker' });
    // In the repository's telemetry: no second read.
    const local = await read([taken], { telemetry: [author, taker] });
    expect(local.ids.sort()).toEqual(['author', 'taker']);
    expect(local.cliSession).not.toHaveBeenCalled();
    // In another checkout: read by id.
    const remote = await read([taken], { byId: { taker } });
    expect(remote.ids.sort()).toEqual(['author', 'taker']);
    expect(remote.cliSession).toHaveBeenCalledWith('taker');
    // Telemetry gone: nobody is added.
    expect((await read([taken])).ids).toEqual(['author']);
  });

  it('does not release a session that took the anchor back after handing its work off', async () => {
    const issue = { kind: 'github' as const, repo: REPO, issue: 4000 };
    expect(
      (
        await read([
          record({ anchor: issue, sha: SHA }),
          record({ to: 'session', at: '2026-12-06T20:00:00.000Z' }),
        ])
      ).ids,
    ).toEqual(['author']);
  });

  it('names a session that took the anchor over when its telemetry cannot be read', async () => {
    const handoffs = new MemoryHandoffStore();
    await handoffs.put(
      record({ to: 'session', sessionId: 'elsewhere' }),
      undefined,
    );
    const found = await readAnchorSessions(
      {
        cliSessions: async () => ({ sessions: [author], warnings: [] }),
        handoffs,
        // Not in the repository's telemetry, and its own read fails.
        cliSession: async () => {
          throw new Error('firestore unavailable');
        },
      },
      ANCHOR,
      { authorship },
    );
    // It is not listed as working, and the anchor is not called free.
    expect(found.sessions).toEqual([author]);
    expect(found.takeoverUnverified).toBe('elsewhere');
    expect(found.warnings).toEqual([
      'Session elsewhere took this over, but its telemetry could not be read.',
    ]);
    // A session telemetry does not know at all took nothing it can hold.
    const gone = await readAnchorSessions(
      {
        cliSessions: async () => ({ sessions: [], warnings: [] }),
        handoffs,
        cliSession: async () => undefined,
      },
      ANCHOR,
    );
    expect(gone).toEqual({ sessions: [], warnings: [] });
  });

  it('answers with the sessions telemetry found, and a warning, when the records cannot be read', async () => {
    const handoffs = new MemoryHandoffStore();
    await handoffs.put(record(), undefined);
    vi.spyOn(handoffs, 'get').mockRejectedValue(new Error('unavailable'));
    const found = await readAnchorSessions(
      {
        cliSessions: async () => ({ sessions: [author], warnings: ['t'] }),
        handoffs,
      },
      ANCHOR,
      { authorship },
    );
    expect(found.sessions).toEqual([author]);
    expect(found.warnings).toEqual([
      't',
      'Handoff records unavailable (unavailable).',
    ]);
    // A session that took the anchor over may be missing: the caller is told.
    expect(found.handoffsUnread).toBe(true);
  });

  it('applies no record at all when one of them cannot be read', async () => {
    // The first author handed the anchor to the fleet, which would drop it;
    // then the second author's records fail to read.
    const second = session({
      sessionId: 'second',
      pr: { number: 4398, url: `https://github.com/${REPO}/pull/4398` },
    });
    const handoffs = new MemoryHandoffStore();
    await handoffs.put(record(), undefined);
    vi.spyOn(handoffs, 'forSession').mockRejectedValue(
      new Error('unavailable'),
    );
    const found = await readAnchorSessions(
      {
        cliSessions: async () => ({
          sessions: [author, second],
          warnings: [],
        }),
        handoffs,
      },
      ANCHOR,
      { authorship },
    );
    // Telemetry alone, as the warning says: both are still listed.
    expect(found.sessions.map(({ sessionId }) => sessionId).sort()).toEqual([
      'author',
      'second',
    ]);
    expect(found.handoffsUnread).toBe(true);
    expect(found.takeoverUnverified).toBeUndefined();
  });

  it('says so too when only an author’s own records cannot be read', async () => {
    const handoffs = new MemoryHandoffStore();
    vi.spyOn(handoffs, 'forSession').mockRejectedValue(
      new Error('a stored handoff record is unreadable'),
    );
    const found = await readAnchorSessions(
      {
        cliSessions: async () => ({ sessions: [author], warnings: [] }),
        handoffs,
      },
      ANCHOR,
      { authorship },
    );
    // Its author keeps the pull request: nothing shows it was handed off.
    expect(found.sessions).toEqual([author]);
    expect(found.handoffsUnread).toBe(true);
    expect(found.warnings).toEqual([
      'Handoff records unavailable (a stored handoff record is unreadable).',
    ]);
  });

  it('leaves an ended session listed: it does not count, so no record is read for it', async () => {
    const ended = { ...author, liveness: 'ended' as const };
    const issue = { kind: 'github' as const, repo: REPO, issue: 4000 };
    expect(
      (
        await read([record({ anchor: issue, sha: SHA })], {
          telemetry: [ended],
        })
      ).ids,
    ).toEqual(['author']);
  });
});
