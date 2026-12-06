// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';

import { pullRequestAuthorship, readAnchorSessions } from './anchor-sessions';
import type { CliSession } from './cli-sessions';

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
