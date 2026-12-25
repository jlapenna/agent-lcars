import { describe, expect, it } from 'vitest';

import {
  activeSinceRangeLowerBound,
  buildSessionDoc,
  buildSessionWrite,
  canonicalActiveSince,
  CLI_SESSION_RETENTION_DAYS,
  ISSUE_AGENT_SESSION_RETENTION_DAYS,
  parseSessionDoc,
} from './session-doc';
import { sessionSpendForWrite } from './session-spend';
import { SessionSummary } from './types';

function baseSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  const summary: SessionSummary = {
    sessionId: 'session-1',
    source: 'cli',
    agent: 'claude-code',
    startedAt: '2026-07-10T10:00:00.000Z',
    lastActivityAt: '2026-07-10T10:05:00.000Z',
    turns: 2,
    toolCallCounts: { Bash: 1 },
    tokens: {
      inputTokens: 10,
      outputTokens: 20,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    },
    deliverables: { prNumbers: [], commitShas: [] },
    ...overrides,
  };
  return summary.source === 'issue-agent' && summary.repo === undefined
    ? { ...summary, repo: { owner: 'jlapenna', name: 'agent-lcars' } }
    : summary;
}

describe('buildSessionDoc', () => {
  it('persists requested and resolved model identities separately', () => {
    const doc = buildSessionDoc(
      baseSummary({
        agent: 'opencode',
        model: 'homelab/default',
        resolvedModel: 'qwen3.8-flash-next',
      }),
      'ended',
    );

    expect(doc.model).toBe('homelab/default');
    expect(doc.resolvedModel).toBe('qwen3.8-flash-next');
  });

  it('persists the parent session of a subagent and omits it on a root session', () => {
    expect(
      buildSessionDoc(baseSummary({ parentSessionId: 'root-1' }), 'ended')
        .parentSessionId,
    ).toBe('root-1');
    expect('parentSessionId' in buildSessionDoc(baseSummary(), 'ended')).toBe(
      false,
    );
  });

  it('clears a stale backend when OpenCode has no current observation', () => {
    const write = buildSessionWrite(
      baseSummary({ agent: 'opencode', status: 'running' }),
      'live',
    );

    expect(write.clearFields).toContain('resolvedModel');
    expect(
      sessionSpendForWrite(write, {
        model: 'homelab/default',
        resolvedModel: 'claude-opus-5',
      }),
    ).toEqual({ tokens: 30, costUsd: 0 });
    expect(
      sessionSpendForWrite(
        buildSessionWrite(
          baseSummary({
            model: 'homelab/default',
            resolvedModel: 'claude-opus-5',
          }),
          'live',
        ),
        undefined,
      ).costUsd,
    ).toBeGreaterThan(0);
  });

  it('builds a cli doc with only cli-relevant optional fields', () => {
    const doc = buildSessionDoc(
      baseSummary({
        host: 'my-laptop',
        cwd: '/home/dev/project',
        worktree: '/home/dev/project/.claude/worktrees/foo',
        branch: 'feat/foo',
      }),
      'live',
    );

    expect(doc).toEqual({
      sessionId: 'session-1',
      source: 'cli',
      agent: 'claude-code',
      liveness: 'live',
      startedAt: '2026-07-10T10:00:00.000Z',
      lastActivityAt: '2026-07-10T10:05:00.000Z',
      expireAt: '2026-08-09T10:05:00.000Z',
      turns: 2,
      toolCallCounts: { Bash: 1 },
      tokens: {
        inputTokens: 10,
        outputTokens: 20,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
      },
      deliverables: { prNumbers: [], commitShas: [] },
      host: 'my-laptop',
      cwd: '/home/dev/project',
      worktree: '/home/dev/project/.claude/worktrees/foo',
      branch: 'feat/foo',
    });
    expect(doc).not.toHaveProperty('runId');
    expect(doc).not.toHaveProperty('issueNumber');
  });

  it('builds an issue-agent doc with runId/issueNumber but no cli fields', () => {
    const doc = buildSessionDoc(
      baseSummary({
        source: 'issue-agent',
        host: 'runner-host',
        cwd: '/home/runner/work/members/members',
      }),
      'ended',
      {
        runId: 'run-123',
        issueNumber: 2539,
        repo: { owner: 'jlapenna', name: 'agent-lcars' },
      },
    );

    const expectedExpireAt = new Date('2026-07-10T10:05:00.000Z');
    expectedExpireAt.setUTCDate(
      expectedExpireAt.getUTCDate() + ISSUE_AGENT_SESSION_RETENTION_DAYS,
    );

    expect(doc).toEqual({
      sessionId: 'session-1',
      source: 'issue-agent',
      agent: 'claude-code',
      repo: { owner: 'jlapenna', name: 'agent-lcars' },
      liveness: 'ended',
      startedAt: '2026-07-10T10:00:00.000Z',
      lastActivityAt: '2026-07-10T10:05:00.000Z',
      expireAt: expectedExpireAt.toISOString(),
      turns: 2,
      toolCallCounts: { Bash: 1 },
      tokens: {
        inputTokens: 10,
        outputTokens: 20,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
      },
      deliverables: { prNumbers: [], commitShas: [] },
      runId: 'run-123',
      issueNumber: 2539,
    });
    expect(doc).not.toHaveProperty('host');
    expect(doc).not.toHaveProperty('cwd');
    expect(doc).not.toHaveProperty('transcriptGcsUri');
  });

  it('records the orchestrator run id as intentId on issue-agent docs', () => {
    const doc = buildSessionDoc(
      baseSummary({ source: 'issue-agent' }),
      'live',
      {
        runId: '987654321',
        issueNumber: 7,
        repo: { owner: 'octo', name: 'example' },
        intentId: 'octo/example#7/r1',
      },
    );
    expect(doc).toMatchObject({
      source: 'issue-agent',
      runId: '987654321',
      intentId: 'octo/example#7/r1',
    });
  });

  it('carries transcriptGcsUri onto an issue-agent doc when present', () => {
    const doc = buildSessionDoc(
      baseSummary({ source: 'issue-agent' }),
      'ended',
      {
        runId: 'run-123',
        issueNumber: 2539,
        transcriptGcsUri:
          'gs://supersprinklesracing-agent-session-transcripts/runs/run-123/session-1.jsonl',
      },
    );

    expect(doc).toMatchObject({
      transcriptGcsUri:
        'gs://supersprinklesracing-agent-session-transcripts/runs/run-123/session-1.jsonl',
    });
  });

  it('omits transcriptGcsUri when absent rather than writing undefined', () => {
    const doc = buildSessionDoc(
      baseSummary({ source: 'issue-agent' }),
      'ended',
      { runId: 'run-123' },
    );

    expect(doc).not.toHaveProperty('transcriptGcsUri');
  });

  it('never carries transcriptGcsUri onto a cli doc even if passed by mistake', () => {
    // BuildSessionDocOptions doesn't discriminate by source, so a caller
    // could pass transcriptGcsUri alongside a cli summary — the builder
    // itself must still gate it to the issue-agent branch, since only
    // IssueAgentSessionDoc declares the field.
    const doc = buildSessionDoc(baseSummary({ source: 'cli' }), 'live', {
      transcriptGcsUri: 'gs://bucket/runs/1/session.jsonl',
    });

    expect(doc).not.toHaveProperty('transcriptGcsUri');
  });

  it('omits optional fields entirely rather than writing undefined', () => {
    const doc = buildSessionDoc(baseSummary(), 'idle');

    expect(Object.keys(doc)).not.toContain('lastToolCall');
    expect(Object.keys(doc)).not.toContain('model');
    expect(Object.keys(doc)).not.toContain('permissionMode');
    expect(Object.keys(doc)).not.toContain('title');
    expect(Object.keys(doc)).not.toContain('host');
    expect(Object.keys(doc)).not.toContain('cwd');
    expect(Object.keys(doc)).not.toContain('worktree');
    expect(Object.keys(doc)).not.toContain('branch');
    expect(Object.keys(doc)).not.toContain('artifacts');
  });

  it('carries artifacts through on a cli doc when present and non-empty', () => {
    const doc = buildSessionDoc(
      baseSummary({ artifacts: ['report.md', 'chart.png'] }),
      'live',
    );

    expect(doc).toMatchObject({ artifacts: ['report.md', 'chart.png'] });
  });

  it('omits an empty artifacts list rather than writing []', () => {
    const doc = buildSessionDoc(baseSummary({ artifacts: [] }), 'live');

    expect(doc).not.toHaveProperty('artifacts');
  });

  it('never carries artifacts onto an issue-agent doc', () => {
    const doc = buildSessionDoc(
      baseSummary({
        source: 'issue-agent',
        artifacts: ['report.md'],
      }),
      'ended',
      { runId: 'run-123' },
    );

    expect(doc).not.toHaveProperty('artifacts');
  });

  it('computes expireAt as lastActivityAt + CLI_SESSION_RETENTION_DAYS for cli docs', () => {
    const doc = buildSessionDoc(
      baseSummary({
        source: 'cli',
        lastActivityAt: '2026-01-01T00:00:00.000Z',
      }),
      'ended',
    );

    const expected = new Date('2026-01-01T00:00:00.000Z');
    expected.setUTCDate(expected.getUTCDate() + CLI_SESSION_RETENTION_DAYS);
    expect(doc.expireAt).toBe(expected.toISOString());
  });

  it('computes expireAt as lastActivityAt + ISSUE_AGENT_SESSION_RETENTION_DAYS for issue-agent docs', () => {
    const doc = buildSessionDoc(
      baseSummary({
        source: 'issue-agent',
        lastActivityAt: '2026-01-01T00:00:00.000Z',
      }),
      'ended',
      { runId: 'run-123' },
    );

    const expected = new Date('2026-01-01T00:00:00.000Z');
    expected.setUTCDate(
      expected.getUTCDate() + ISSUE_AGENT_SESSION_RETENTION_DAYS,
    );
    expect(doc.expireAt).toBe(expected.toISOString());
  });

  it('omits expireAt for a native work item session, which expires when the item closes', () => {
    const doc = buildSessionDoc(
      baseSummary({
        source: 'issue-agent',
        lastActivityAt: '2026-01-01T00:00:00.000Z',
      }),
      'live',
      { runId: 'run-123', intentId: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r2' },
    );

    expect(doc).not.toHaveProperty('expireAt');
  });

  it('keeps the activity-based expireAt for a GitHub-anchored run', () => {
    const doc = buildSessionDoc(
      baseSummary({
        source: 'issue-agent',
        lastActivityAt: '2026-01-01T00:00:00.000Z',
      }),
      'live',
      { runId: 'run-123', intentId: 'octo/example#3107/r1' },
    );

    expect(doc.expireAt).toBeDefined();
  });

  it('omits expireAt instead of throwing when lastActivityAt has no parseable timestamp (cli)', () => {
    const doc = buildSessionDoc(
      baseSummary({ source: 'cli', lastActivityAt: '' }),
      'ended',
    );

    expect(doc).not.toHaveProperty('expireAt');
  });

  it('omits expireAt instead of throwing when lastActivityAt has no parseable timestamp (issue-agent)', () => {
    const doc = buildSessionDoc(
      baseSummary({ source: 'issue-agent', lastActivityAt: '' }),
      'ended',
      { runId: 'run-123' },
    );

    expect(doc).not.toHaveProperty('expireAt');
  });

  it('carries lastToolCall/model/permissionMode/title through when present', () => {
    const doc = buildSessionDoc(
      baseSummary({
        lastToolCall: { name: 'Edit', timestamp: '2026-07-10T10:04:00.000Z' },
        model: 'claude-sonnet-5',
        permissionMode: 'default',
        title: 'Fix flaky test',
      }),
      'live',
    );

    expect(doc).toMatchObject({
      lastToolCall: { name: 'Edit', timestamp: '2026-07-10T10:04:00.000Z' },
      model: 'claude-sonnet-5',
      permissionMode: 'default',
      title: 'Fix flaky test',
    });
  });

  it('stores where a title came from, and clears a source it no longer knows', () => {
    const declared = buildSessionWrite(
      baseSummary({ title: 'Fix flaky test', titleSource: 'declared' }),
      'live',
    );
    expect(declared.doc).toMatchObject({
      title: 'Fix flaky test',
      titleSource: 'declared',
    });
    expect(declared.clearFields).not.toContain('titleSource');
    // The declaration was withdrawn: the first prompt is the title again.
    const inferred = buildSessionWrite(
      baseSummary({ title: 'please fix the test', titleSource: 'inferred' }),
      'live',
    );
    expect(inferred.doc.titleSource).toBe('inferred');
    // A title of unknown source, or none, leaves no stored `declared`.
    for (const summary of [
      baseSummary({ title: 'Fix flaky test' }),
      baseSummary({ titleSource: 'declared' }),
      baseSummary(),
    ]) {
      const write = buildSessionWrite(summary, 'live');
      expect(write.doc).not.toHaveProperty('titleSource');
      expect(write.clearFields).toContain('titleSource');
    }
  });

  it('carries totalCostUsd/result through when present, on either source', () => {
    const cliDoc = buildSessionDoc(
      baseSummary({
        totalCostUsd: 0.42,
        result: { subtype: 'success', isError: false },
      }),
      'ended',
    );
    expect(cliDoc).toMatchObject({
      totalCostUsd: 0.42,
      result: { subtype: 'success', isError: false },
    });

    const issueAgentDoc = buildSessionDoc(
      baseSummary({
        source: 'issue-agent',
        totalCostUsd: 0,
        result: { subtype: 'error_max_turns', isError: true },
      }),
      'ended',
      { runId: 'run-123' },
    );
    expect(issueAgentDoc).toMatchObject({
      totalCostUsd: 0,
      result: { subtype: 'error_max_turns', isError: true },
    });
  });

  it('omits totalCostUsd/result entirely when absent from the summary', () => {
    const doc = buildSessionDoc(baseSummary(), 'idle');
    expect(doc).not.toHaveProperty('totalCostUsd');
    expect(doc).not.toHaveProperty('result');
  });

  it('threads agent through onto the doc when present on the summary', () => {
    const doc = buildSessionDoc(baseSummary({ agent: 'opencode' }), 'live');
    expect(doc).toMatchObject({ agent: 'opencode' });
  });

  it('rejects a summary that lacks an explicit agent', () => {
    const summary = baseSummary();
    delete (summary as Partial<SessionSummary>).agent;
    expect(() => buildSessionDoc(summary, 'idle')).toThrow('explicit agent');
  });

  it('threads agent through on an issue-agent doc too', () => {
    const doc = buildSessionDoc(
      baseSummary({ source: 'issue-agent', agent: 'claude-code' }),
      'ended',
      { runId: 'run-123' },
    );
    expect(doc).toMatchObject({ agent: 'claude-code' });
  });

  it('threads repo through from summary.repo on a cli doc', () => {
    const doc = buildSessionDoc(
      baseSummary({
        repo: { owner: 'supersprinklesracing', name: 'sprinkles' },
      }),
      'live',
    );
    expect(doc).toMatchObject({
      repo: { owner: 'supersprinklesracing', name: 'sprinkles' },
    });
  });

  it('omits repo entirely when absent from the summary (cli)', () => {
    const doc = buildSessionDoc(baseSummary(), 'idle');
    expect(doc).not.toHaveProperty('repo');
  });

  it('threads repo through from options.repo on an issue-agent doc, not from summary.repo', () => {
    const doc = buildSessionDoc(
      baseSummary({
        source: 'issue-agent',
        // A summary-level repo (as a cli source would carry) must be
        // ignored on this branch — only options.repo is consulted.
        repo: { owner: 'wrong-owner', name: 'wrong-name' },
      }),
      'ended',
      {
        runId: 'run-123',
        repo: { owner: 'supersprinklesracing', name: 'sprinkles' },
      },
    );
    expect(doc).toMatchObject({
      repo: { owner: 'supersprinklesracing', name: 'sprinkles' },
    });
  });

  it('rejects an issue-agent summary with no repository', () => {
    const summary = baseSummary({ source: 'issue-agent' });
    delete (summary as Partial<SessionSummary>).repo;
    expect(() =>
      buildSessionDoc(summary, 'ended', { runId: 'run-123' }),
    ).toThrow('canonical GitHub repo');
  });

  it('sets renderable: true on an issue-agent doc archiving a claude-code transcript', () => {
    const doc = buildSessionDoc(
      baseSummary({ source: 'issue-agent', agent: 'claude-code' }),
      'ended',
      {
        runId: 'run-123',
        transcriptGcsUri:
          'gs://bucket/runs/run-123/claude-code/session-1.jsonl',
      },
    );
    expect(doc).toMatchObject({ renderable: true });
  });

  // parseTranscriptTimeline (the console's raw-transcript renderer) has no
  // parser for Codex's rollout JSONL shape, even though codexAdapter itself
  // reduces it fine for stats - see isRenderableTranscriptAgent's doc
  // comment. This is the case Bug 3 (agent-lcars#645) got wrong: the
  // console used to gate on a registry that already disagreed with this.
  it('sets renderable: true on an issue-agent doc archiving a codex transcript', () => {
    const doc = buildSessionDoc(
      baseSummary({ source: 'issue-agent', agent: 'codex' }),
      'ended',
      {
        runId: 'run-123',
        transcriptGcsUri: 'gs://bucket/runs/run-123/codex/session-1.jsonl',
      },
    );
    expect(doc).toMatchObject({ renderable: true });
  });

  it('writes renderable from the explicit agent on an archived issue session', () => {
    const doc = buildSessionDoc(
      baseSummary({ source: 'issue-agent' }),
      'ended',
      {
        runId: 'run-123',
        transcriptGcsUri: 'gs://bucket/runs/run-123/session-1.jsonl',
      },
    );
    expect(doc).toMatchObject({ renderable: true });
  });

  it('omits renderable entirely when there is no transcriptGcsUri to describe', () => {
    const doc = buildSessionDoc(
      baseSummary({ source: 'issue-agent', agent: 'claude-code' }),
      'ended',
      { runId: 'run-123' },
    );
    expect(doc).not.toHaveProperty('renderable');
  });

  it('never carries renderable onto a cli doc even when transcriptGcsUri is passed by mistake', () => {
    const doc = buildSessionDoc(baseSummary({ source: 'cli' }), 'live', {
      transcriptGcsUri: 'gs://bucket/runs/1/session.jsonl',
    });
    expect(doc).not.toHaveProperty('renderable');
  });

  it('never carries options.repo onto a cli doc', () => {
    // BuildSessionDocOptions doesn't discriminate by source, so a caller
    // could pass repo alongside a cli summary — the builder itself must
    // still gate it to the issue-agent branch.
    const doc = buildSessionDoc(baseSummary({ source: 'cli' }), 'live', {
      repo: { owner: 'supersprinklesracing', name: 'sprinkles' },
    });
    expect(doc).not.toHaveProperty('repo');
  });

  it('carries status/statusUpdatedAt through when present on the summary', () => {
    const doc = buildSessionDoc(
      baseSummary({
        status: 'waiting on CI for #1247',
        statusUpdatedAt: '2026-07-10T10:03:00.000Z',
      }),
      'live',
    );

    expect(doc).toMatchObject({
      status: 'waiting on CI for #1247',
      statusUpdatedAt: '2026-07-10T10:03:00.000Z',
    });
  });

  it('omits status/statusUpdatedAt entirely rather than writing undefined', () => {
    const doc = buildSessionDoc(baseSummary(), 'idle');

    expect(doc).not.toHaveProperty('status');
    expect(doc).not.toHaveProperty('statusUpdatedAt');
  });
});

describe('parseSessionDoc', () => {
  it('accepts a repo-less CLI session and rejects every retired persisted compatibility shape', () => {
    expect(parseSessionDoc({ source: 'cli', agent: 'codex' })).toMatchObject({
      source: 'cli',
      agent: 'codex',
    });

    expect(() => parseSessionDoc({ source: 'cli' })).toThrow('explicit agent');
    expect(() =>
      parseSessionDoc({
        source: 'cli',
        agent: 'codex',
        repo: { owner: 'bad owner', name: 'repo' },
      }),
    ).toThrow('malformed GitHub repo');
    expect(() =>
      parseSessionDoc({ source: 'issue-agent', agent: 'claude-code' }),
    ).toThrow('canonical GitHub repo');
    expect(() =>
      parseSessionDoc({
        source: 'issue-agent',
        agent: 'claude-code',
        repo: { owner: 'jlapenna', name: 'agent-lcars' },
        transcriptGcsUri: 'gs://bucket/session.jsonl',
      }),
    ).toThrow('explicit renderable');
    expect(() =>
      parseSessionDoc({
        source: 'issue-agent',
        agent: 'claude-code',
        repo: { owner: 'jlapenna', name: 'agent-lcars' },
        renderable: true,
      }),
    ).toThrow('cannot declare renderable');
  });
});

describe('buildSessionWrite', () => {
  it('carries the built doc through unchanged', () => {
    const summary = baseSummary({
      status: 'waiting on CI for #1247',
      statusUpdatedAt: '2026-07-10T10:03:00.000Z',
    });

    const write = buildSessionWrite(summary, 'live');

    expect(write.doc).toEqual(buildSessionDoc(summary, 'live'));
  });

  it('requests no clear when the summary carries a status', () => {
    const write = buildSessionWrite(
      baseSummary({
        status: 'waiting on CI for #1247',
        statusUpdatedAt: '2026-07-10T10:03:00.000Z',
      }),
      'live',
    );

    expect(write.clearFields).not.toContain('status');
  });

  it('requests both status fields cleared, unconditionally, when the summary carries no status', () => {
    const write = buildSessionWrite(baseSummary(), 'live');

    expect(write.clearFields).toEqual(
      expect.arrayContaining(['status', 'statusUpdatedAt']),
    );
  });

  it('never clears expireAt, so a late sidecar write cannot undo the close stamp', () => {
    for (const write of [
      buildSessionWrite(baseSummary({ source: 'issue-agent' }), 'ended', {
        runId: 'run-123',
        intentId: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1',
      }),
      buildSessionWrite(baseSummary({ source: 'cli' }), 'ended', {
        forceSource: 'issue-agent',
        repo: { owner: 'jlapenna', name: 'agent-lcars' },
        runId: 'run-123',
        intentId: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1',
      }),
    ]) {
      expect(write.doc).not.toHaveProperty('expireAt');
      expect(write.clearFields).not.toContain('expireAt');
    }
  });

  it('requests a clear even for a runner-mode write that never had a status', () => {
    // Deliberate: see buildSessionWrite's own doc comment. There is no
    // "was the overlay even enabled" gate here.
    const write = buildSessionWrite(
      baseSummary({ source: 'issue-agent' }),
      'ended',
      { runId: 'run-123' },
    );

    expect(write.clearFields).toEqual(
      expect.arrayContaining(['status', 'statusUpdatedAt']),
    );
  });
});

describe('explicit CLI archive capability', () => {
  it('requires opt-in archive metadata before carrying a CLI transcript', () => {
    const options = {
      transcriptGcsUri:
        'gs://cli-archives/cli/host/claude-code/session-1.jsonl',
      cliTranscriptArchive: {
        status: 'available' as const,
        expiresAt: '2026-08-09T10:05:00Z',
      },
    };
    const doc = buildSessionDoc(baseSummary(), 'ended', options);
    expect(parseSessionDoc(doc)).toMatchObject({
      source: 'cli',
      transcriptGcsUri: options.transcriptGcsUri,
      renderable: true,
    });
    expect(() =>
      parseSessionDoc({ ...doc, cliTranscriptArchive: undefined }),
    ).toThrow('explicit available');
    expect(() =>
      parseSessionDoc({
        ...doc,
        cliTranscriptArchive: { status: 'available', expiresAt: 'invalid' },
      }),
    ).toThrow('expiry');
    expect(() =>
      buildSessionDoc(baseSummary(), 'ended', {
        cliTranscriptArchive: { status: 'available' },
      }),
    ).toThrow('valid expiry');
  });
  it('revokes stale stored archive capabilities when consent disappears or capture fails', () => {
    const revoked = buildSessionWrite(baseSummary(), 'ended');
    expect(revoked.clearFields).toEqual(
      expect.arrayContaining([
        'cliTranscriptArchive',
        'transcriptGcsUri',
        'renderable',
      ]),
    );
    const failed = buildSessionWrite(baseSummary(), 'ended', {
      cliTranscriptArchive: { status: 'failed' },
    });
    expect(failed.doc).toMatchObject({
      cliTranscriptArchive: { status: 'failed' },
    });
    expect(failed.clearFields).toEqual(
      expect.arrayContaining(['transcriptGcsUri', 'renderable']),
    );
    expect(failed.clearFields).not.toContain('cliTranscriptArchive');
  });
});

describe('herdr pane', () => {
  it('stores the pane on a CLI doc and clears it when the summary has none', () => {
    const observed = buildSessionWrite(
      baseSummary({ host: 'pike', herdrPaneId: 't36' }),
      'live',
    );
    expect(observed.doc).toMatchObject({ host: 'pike', herdrPaneId: 't36' });
    expect(observed.clearFields).not.toContain('herdrPaneId');

    const gone = buildSessionWrite(baseSummary({ host: 'pike' }), 'live');
    expect(Object.keys(gone.doc)).not.toContain('herdrPaneId');
    expect(gone.clearFields).toContain('herdrPaneId');
  });

  it('never stores a pane for a runner session, and clears one left behind', () => {
    const write = buildSessionWrite(
      baseSummary({ source: 'issue-agent', herdrPaneId: 't36' }),
      'live',
    );
    expect(Object.keys(write.doc)).not.toContain('herdrPaneId');
    expect(write.clearFields).toContain('herdrPaneId');
  });

  it('drops a stored pane that is malformed or on a runner session, without refusing the document', () => {
    expect(
      parseSessionDoc({ source: 'cli', agent: 'codex', herdrPaneId: 't36' }),
    ).toMatchObject({ herdrPaneId: 't36' });
    for (const doc of [
      { source: 'cli', agent: 'codex', herdrPaneId: 'laptop/t7' },
      { source: 'cli', agent: 'codex', herdrPaneId: 'w1:p1' },
      { source: 'cli', agent: 'codex', herdrPaneId: 36 },
      {
        source: 'issue-agent',
        agent: 'codex',
        repo: { owner: 'jlapenna', name: 'agent-lcars' },
        herdrPaneId: 't36',
      },
    ]) {
      const parsed = parseSessionDoc(doc);
      expect(parsed).toMatchObject({ source: doc.source, agent: 'codex' });
      expect(Object.keys(parsed)).not.toContain('herdrPaneId');
      // The stored value is left alone for the next write to clear.
      expect(Object.keys(doc)).toContain('herdrPaneId');
    }
  });
});

describe('canonicalActiveSince', () => {
  it('maps a cutoff in another zone onto the UTC instant it names', () => {
    expect(canonicalActiveSince('2026-11-12T20:00:00+02:00')).toBe(
      '2026-11-12T18:00:00.000Z',
    );
  });

  it('adds the milliseconds a stored activity time always carries', () => {
    // '2026-11-12T18:00:00Z' sorts after '2026-11-12T18:00:00.000Z' as text, so
    // the stored spelling is the one a range comparison has to use.
    expect(canonicalActiveSince('2026-11-12T18:00:00Z')).toBe(
      '2026-11-12T18:00:00.000Z',
    );
  });

  it('leaves an already canonical cutoff alone', () => {
    const canonical = '2026-07-11T12:00:00.000Z';
    expect(canonicalActiveSince(canonical)).toBe(canonical);
  });

  it('rejects a cutoff that names no instant', () => {
    expect(() => canonicalActiveSince('last tuesday')).toThrow(RangeError);
  });
});

describe('activeSinceRangeLowerBound', () => {
  it('bounds at the second so mixed-precision spellings are still found', () => {
    // '…T10:00:00Z' sorts after '…T10:00:00.500Z' as text, so the canonical
    // cutoff cannot be used directly as a string range bound. The prefix admits
    // both spellings; the reader's instant filter decides which one qualifies.
    expect(activeSinceRangeLowerBound('2026-11-20T10:00:00.500Z')).toBe(
      '2026-11-20T10:00:00.',
    );
    expect('2026-11-20T10:00:00Z' >= '2026-11-20T10:00:00.').toBe(true);
    expect('2026-11-20T10:00:00.500Z' >= '2026-11-20T10:00:00.').toBe(true);
    expect('2026-11-20T09:59:59.999Z' >= '2026-11-20T10:00:00.').toBe(false);
  });

  it('normalizes an offset cutoff before truncating it', () => {
    expect(activeSinceRangeLowerBound('2026-11-12T20:00:00+02:00')).toBe(
      '2026-11-12T18:00:00.',
    );
  });
});
