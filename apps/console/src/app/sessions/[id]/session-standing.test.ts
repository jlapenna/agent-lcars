import type {
  CliSessionDoc,
  IssueAgentSessionDoc,
} from '@agent-lcars/telemetry';
import { describe, expect, it } from 'vitest';

import {
  sessionStanding,
  sessionSubtitle,
  sessionTaskAnchor,
} from './session-standing';

const base = {
  agent: 'claude-code' as const,
  liveness: 'ended' as const,
  startedAt: '2026-07-10T10:00:00.000Z',
  lastActivityAt: '2026-07-10T10:05:00.000Z',
  turns: 1,
  toolCallCounts: {},
  tokens: {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
  },
  deliverables: { prNumbers: [], commitShas: [] },
};
const run = (
  overrides: Partial<IssueAgentSessionDoc> = {},
): IssueAgentSessionDoc => ({
  ...base,
  sessionId: 'agent-1',
  source: 'issue-agent',
  repo: { owner: 'jlapenna', name: 'homelab' },
  ...overrides,
});
const local: CliSessionDoc = { ...base, sessionId: 'cli-1', source: 'cli' };

describe('sessionStanding', () => {
  it('says a session at work is working, and never that an idle one waits on a person', () => {
    expect(sessionStanding(local, 'live')).toMatchObject({
      tone: 'busy',
      lead: 'Working · active',
      over: false,
    });
    expect(sessionStanding(local, 'idle')).toMatchObject({
      tone: 'idle',
      lead: 'Idle · last active',
    });
    expect(sessionStanding(local, 'stale')).toMatchObject({
      tone: 'warn',
      lead: 'Stale · last active',
    });
  });

  it('says what a blocked session waits for, since it began to wait', () => {
    const since = '2026-07-10T10:04:00.000Z';
    expect(
      sessionStanding(
        { ...local, blocked: { reason: 'permission', since } },
        'blocked',
      ),
    ).toEqual({
      tone: 'warn',
      lead: 'Waiting for approval · since',
      at: since,
      over: false,
    });
    expect(sessionStanding(local, 'blocked')).toMatchObject({
      lead: 'Waiting for a person · since',
      at: local.lastActivityAt,
    });
  });

  it('reads an ended session from its recorded result', () => {
    expect(sessionStanding(local, 'ended')).toMatchObject({
      tone: 'neutral',
      lead: 'Ended',
      over: true,
    });
    expect(
      sessionStanding(
        run({ result: { subtype: 'success', isError: false } }),
        'ended',
      ),
    ).toMatchObject({ tone: 'ok', lead: 'Finished' });
    expect(
      sessionStanding(
        run({ result: { subtype: 'error_during_execution', isError: true } }),
        'ended',
      ),
    ).toMatchObject({
      tone: 'fail',
      lead: 'Failed',
      reason: 'failed during execution',
    });
    expect(
      sessionStanding(
        run({ result: { subtype: 'error_new_kind', isError: true } }),
        'ended',
      ).reason,
    ).toBe('error_new_kind');
  });

  it('does not call a result recorded mid-session an ending', () => {
    expect(
      sessionStanding(
        run({ result: { subtype: 'success', isError: false } }),
        'live',
      ).lead,
    ).toBe('Working · active');
  });
});

describe('sessionTaskAnchor', () => {
  it('reads a native or GitHub task from the run id', () => {
    expect(
      sessionTaskAnchor(
        run({ intentId: 'work:01M91C0BQFYGXFA2DBTP19RNQY/r1' }),
      ),
    ).toEqual({ workId: '01M91C0BQFYGXFA2DBTP19RNQY' });
    expect(
      sessionTaskAnchor(run({ runId: 'jlapenna/homelab#3815/r2' })),
    ).toEqual({ repo: 'jlapenna/homelab', issue: 3815 });
  });

  it('falls back to the recorded issue for a run id that names no task', () => {
    expect(
      sessionTaskAnchor(run({ runId: '45162505558', issueNumber: 12 })),
    ).toEqual({ repo: 'jlapenna/homelab', issue: 12 });
    expect(sessionTaskAnchor(run({ runId: '45162505558' }))).toBeUndefined();
  });

  it('gives a local session no task of its own', () => {
    expect(sessionTaskAnchor(local)).toBeUndefined();
  });
});

describe('sessionSubtitle', () => {
  it('names the kind of session, its agent and repository', () => {
    expect(sessionSubtitle(run())).toBe(
      'Fleet run · claude-code · jlapenna/homelab',
    );
    expect(sessionSubtitle(local)).toBe('Local session · claude-code');
  });
});
