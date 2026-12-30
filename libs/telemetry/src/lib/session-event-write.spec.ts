import { describe, expect, it } from 'vitest';

import { type SessionEventV1 } from './session-event';
import { isNewerHookWrite, sessionWriteForEvent } from './session-event-write';
import { type SessionDoc, type SessionSummary } from './types';

const NOW = '2026-10-12T12:00:00.000Z';
const REPO = { owner: 'jlapenna', name: 'agent-lcars' };
const summary: SessionSummary = {
  sessionId: 'sess-1',
  source: 'cli',
  agent: 'claude-code',
  startedAt: '2026-10-12T10:00:00.000Z',
  lastActivityAt: '2026-10-12T11:59:00.000Z',
  turns: 3,
  toolCallCounts: { Bash: 2 },
  tokens: {
    inputTokens: 10,
    outputTokens: 20,
    cacheCreationTokens: 0,
    cacheReadTokens: 5,
  },
  deliverables: { prNumbers: [], commitShas: [] },
  repo: REPO,
};
function event(overrides: Partial<SessionEventV1> = {}): SessionEventV1 {
  return {
    version: 1,
    eventId: 'evt-1',
    seq: 2,
    occurredAt: NOW,
    host: 'laforge',
    agent: 'claude-code',
    sessionId: 'sess-1',
    kind: 'tool',
    runtime: {
      name: 'claude-code',
      hookEvent: 'PostToolUse',
      clientVersion: '0.3.0',
    },
    summary,
    ...overrides,
  };
}
const observer = {
  kind: 'hook' as const,
  runtime: 'claude-code' as const,
  host: 'laforge',
  seq: 5,
  eventId: 'e5',
  occurredAt: NOW,
};

describe('sessionWriteForEvent', () => {
  it('keeps validated checkout corroboration after retirement without crossing actors or repositories', () => {
    const checkout = {
      repo: REPO,
      githubActor: 'jlapenna',
      branch: 'fix/actual',
      head: 'a'.repeat(40),
      observedAt: NOW,
    };
    const details = {
      ...summary,
      githubActor: 'jlapenna',
      deliverables: {
        ...summary.deliverables,
        claudeSessionId: 'session_actual',
        publicationCheckouts: [checkout],
      },
    };
    const first = sessionWriteForEvent(
      event({ summary: details }),
      undefined,
      NOW,
    )!.doc;
    expect(first.deliverables).toMatchObject({
      claudeSessionId: 'session_actual',
      publicationCheckouts: [checkout],
    });
    const retired = {
      ...details,
      deliverables: { ...details.deliverables, publicationCheckouts: [] },
    };
    expect(
      sessionWriteForEvent(event({ summary: retired }), first, NOW)?.doc
        .deliverables.publicationCheckouts,
    ).toEqual([checkout]);
    for (const patch of [
      { githubActor: 'another' },
      { repo: { owner: 'another', name: 'repo' } },
    ]) {
      expect(
        sessionWriteForEvent(
          event({ summary: { ...retired, ...patch } }),
          first,
          NOW,
        )?.doc.deliverables.publicationCheckouts,
      ).toEqual([]);
    }
  });
  it('keeps a declared title source through a lifecycle-only end event', () => {
    const existing = sessionWriteForEvent(
      event({
        summary: {
          ...summary,
          title: 'Fix the importer',
          titleSource: 'declared',
        },
      }),
      undefined,
      NOW,
    )!.doc;
    expect(existing.titleSource).toBe('declared');
    const ending = sessionWriteForEvent(
      event({ summary: undefined, kind: 'end' }),
      existing,
      NOW,
    );
    expect(ending?.doc).toMatchObject({
      title: 'Fix the importer',
      titleSource: 'declared',
      liveness: 'ended',
    });
    expect(ending?.clearFields).not.toContain('titleSource');
    // A later summary whose title is the first prompt replaces the source.
    const retitled = sessionWriteForEvent(
      event({
        summary: { ...summary, title: 'please fix', titleSource: 'inferred' },
      }),
      existing,
      NOW,
    );
    expect(retitled?.doc.titleSource).toBe('inferred');
  });

  it('preserves observed actor in a lifecycle-only end event and clears it on a failed refresh', () => {
    const existing = sessionWriteForEvent(
      event({ summary: { ...summary, githubActor: 'jlapenna' } }),
      undefined,
      NOW,
    )!.doc;
    const ending = sessionWriteForEvent(
      event({ summary: undefined, kind: 'end' }),
      existing,
      NOW,
    );
    expect(ending?.doc).toMatchObject({
      githubActor: 'jlapenna',
      liveness: 'ended',
    });
    expect(ending?.clearFields).not.toContain('githubActor');
    const unavailable = sessionWriteForEvent(event(), existing, NOW);
    expect(unavailable?.doc).not.toHaveProperty('githubActor');
    expect(unavailable?.clearFields).toContain('githubActor');
  });

  it('builds a live cli doc with hook provenance', () => {
    const write = sessionWriteForEvent(event(), undefined, NOW);
    expect(write?.doc).toMatchObject({
      source: 'cli',
      liveness: 'live',
      observedAt: NOW,
      host: 'laforge',
      observer: {
        kind: 'hook',
        host: 'laforge',
        seq: 2,
        clientVersion: '0.3.0',
      },
    });
  });

  it('maps stop and end, and never trusts the summary source', () => {
    expect(
      sessionWriteForEvent(event({ kind: 'stop' }), undefined, NOW)?.doc
        .liveness,
    ).toBe('idle');
    expect(
      sessionWriteForEvent(event({ kind: 'end' }), undefined, NOW)?.doc
        .liveness,
    ).toBe('ended');
    expect(
      sessionWriteForEvent(
        event({ summary: { ...summary, source: 'issue-agent' } }),
        undefined,
        NOW,
      )?.doc.source,
    ).toBe('cli');
  });

  it('uses runner context for issue-agent docs', () => {
    const runner = {
      runId: 'run-1',
      issueNumber: 5,
      repo: { owner: 'jlapenna', name: 'agent-lcars' },
    };
    expect(
      sessionWriteForEvent(event({ runner }), undefined, NOW)?.doc,
    ).toMatchObject({
      source: 'issue-agent',
      runId: 'run-1',
      issueNumber: 5,
    });
  });

  it('applies a lifecycle-only event on top of the stored doc, or not at all without one', () => {
    const stored = {
      sessionId: 'sess-1',
      source: 'cli',
      agent: 'claude-code',
      liveness: 'live',
      startedAt: summary.startedAt,
      lastActivityAt: summary.lastActivityAt,
      turns: 7,
      toolCallCounts: {},
      tokens: summary.tokens,
      deliverables: summary.deliverables,
      title: 'kept',
      branch: 'main',
    } as SessionDoc;
    const { summary: _omit, ...lifecycle } = { ...event({ kind: 'end' }) };
    expect(sessionWriteForEvent(lifecycle, stored, NOW)?.doc).toMatchObject({
      liveness: 'ended',
      turns: 7,
      title: 'kept',
      branch: 'main',
    });
    expect(sessionWriteForEvent(lifecycle, undefined, NOW)).toBeUndefined();
  });

  it('applies the terminal a liveness-only event observed (#3805)', () => {
    const stored = {
      sessionId: 'sess-1',
      source: 'cli',
      agent: 'claude-code',
      liveness: 'ended',
      host: 'laforge',
      startedAt: summary.startedAt,
      lastActivityAt: '2026-10-12T09:00:00.000Z',
      turns: 7,
      toolCallCounts: {},
      tokens: summary.tokens,
      deliverables: { prNumbers: [], commitShas: [] },
      repo: REPO,
      herdrPaneId: 't1',
    } as SessionDoc;
    const { summary: _omit, ...base } = { ...event({ kind: 'start' }) };
    const moved = sessionWriteForEvent(
      { ...base, herdrPane: { paneId: 't2' } },
      stored,
      NOW,
    );
    expect(moved?.doc).toMatchObject({ herdrPaneId: 't2', repo: REPO });
    const cleared = sessionWriteForEvent(
      { ...base, herdrPane: {} },
      stored,
      NOW,
    );
    expect(cleared?.doc).not.toHaveProperty('herdrPaneId');
    expect(cleared?.clearFields).toContain('herdrPaneId');
    expect(sessionWriteForEvent(base, stored, NOW)?.doc).toMatchObject({
      herdrPaneId: 't1',
    });
  });

  it('introduces a session once, and never over what is stored', () => {
    const introduction = event({ introduces: true, summary });
    expect(
      sessionWriteForEvent(introduction, undefined, NOW)?.doc,
    ).toMatchObject({ sessionId: 'sess-1', liveness: 'live' });
    const stored = sessionWriteForEvent(
      event({ summary: { ...summary, title: 'Known', turns: 7 } }),
      undefined,
      NOW,
    )?.doc;
    const write = sessionWriteForEvent(
      event({
        introduces: true,
        summary: { ...summary, title: undefined, turns: 0 },
      }),
      stored,
      NOW,
    );
    expect(write?.doc).toMatchObject({ title: 'Known', turns: 7 });
  });

  it('advances activity for a liveness-only event and keeps the stored repository (#3805)', () => {
    const stored = {
      sessionId: 'sess-1',
      source: 'cli',
      agent: 'claude-code',
      liveness: 'idle',
      host: 'laforge',
      startedAt: summary.startedAt,
      lastActivityAt: '2026-10-12T09:00:00.000Z',
      turns: 7,
      toolCallCounts: {},
      tokens: summary.tokens,
      deliverables: { prNumbers: [12], commitShas: ['a'.repeat(40)] },
      repo: REPO,
      branch: 'fix/thing',
    } as SessionDoc;
    for (const kind of ['prompt', 'tool', 'stop'] as const) {
      const { summary: _omit, ...liveness } = { ...event({ kind }) };
      const doc = sessionWriteForEvent(liveness, stored, NOW)?.doc;
      expect(doc).toMatchObject({
        lastActivityAt: NOW,
        liveness: kind === 'stop' ? 'idle' : 'live',
        repo: REPO,
        branch: 'fix/thing',
        deliverables: { prNumbers: [12], commitShas: ['a'.repeat(40)] },
      });
    }
    const { summary: _omit, ...late } = {
      ...event({ kind: 'tool', occurredAt: '2026-10-12T08:00:00.000Z' }),
    };
    expect(sessionWriteForEvent(late, stored, NOW)?.doc.lastActivityAt).toBe(
      stored.lastActivityAt,
    );
    const { summary: _end, ...end } = { ...event({ kind: 'end' }) };
    expect(sessionWriteForEvent(end, stored, NOW)?.doc.lastActivityAt).toBe(
      stored.lastActivityAt,
    );
  });
});

describe('sessionWriteForEvent token minutes', () => {
  it('records the tokens this event added to the stored doc', () => {
    const stored = sessionWriteForEvent(event(), undefined, NOW)?.doc;
    expect(stored?.tokenMinutes).toEqual([]);
    const grown = event({
      summary: { ...summary, tokens: { ...summary.tokens, outputTokens: 120 } },
    });
    expect(
      sessionWriteForEvent(grown, stored as SessionDoc, NOW)?.doc.tokenMinutes,
    ).toEqual([{ minute: '2026-10-12T12:00:00.000Z', tokens: 100 }]);
  });
});

describe('sessionWriteForEvent archive preservation', () => {
  it('keeps the daemon-recorded transcript archive on a hook write', () => {
    const stored = {
      sessionId: 'sess-1',
      source: 'cli',
      agent: 'claude-code',
      liveness: 'live',
      startedAt: summary.startedAt,
      lastActivityAt: summary.lastActivityAt,
      turns: 2,
      toolCallCounts: {},
      tokens: summary.tokens,
      deliverables: summary.deliverables,
      cliTranscriptArchive: {
        status: 'available',
        expiresAt: '2026-11-11T00:00:00.000Z',
      },
      transcriptGcsUri: 'gs://bucket/sess-1.jsonl',
      renderable: true,
    } as unknown as SessionDoc;
    const write = sessionWriteForEvent(event(), stored, NOW);
    expect(write?.doc).toMatchObject({
      cliTranscriptArchive: { status: 'available' },
      transcriptGcsUri: 'gs://bucket/sess-1.jsonl',
      renderable: true,
    });
    expect(write?.clearFields).not.toContain('transcriptGcsUri');
    expect(write?.clearFields).not.toContain('cliTranscriptArchive');
  });
});

describe('isNewerHookWrite', () => {
  it('refuses an equal or older seq from the same host', () => {
    expect(isNewerHookWrite({ ...observer, seq: 5 }, observer)).toBe(false);
    expect(isNewerHookWrite({ ...observer, seq: 9 }, observer)).toBe(false);
  });

  it('applies a newer seq, another host, a non-hook writer, or no stored observer', () => {
    expect(isNewerHookWrite({ ...observer, seq: 4 }, observer)).toBe(true);
    expect(
      isNewerHookWrite({ ...observer, host: 'janeway', seq: 99 }, observer),
    ).toBe(true);
    expect(
      isNewerHookWrite({ kind: 'daemon', host: 'laforge', seq: 99 }, observer),
    ).toBe(true);
    expect(isNewerHookWrite(undefined, observer)).toBe(true);
    expect(isNewerHookWrite({ ...observer, seq: 9 }, undefined)).toBe(true);
  });
});

describe('sessionWriteForEvent herdr pane', () => {
  it('carries the stored pane through a lifecycle-only event', () => {
    const stored = sessionWriteForEvent(
      event({ summary: { ...summary, herdrPaneId: 't36' } }),
      undefined,
      NOW,
    )?.doc as SessionDoc;
    expect(stored).toMatchObject({ herdrPaneId: 't36' });

    const { summary: _omit, ...lifecycle } = { ...event({ kind: 'stop' }) };
    const write = sessionWriteForEvent(lifecycle, stored, NOW);
    expect(write?.doc).toMatchObject({ liveness: 'idle', herdrPaneId: 't36' });
    expect(write?.clearFields).not.toContain('herdrPaneId');
  });

  it('clears the stored pane when a later summary reports none', () => {
    const stored = sessionWriteForEvent(
      event({ summary: { ...summary, herdrPaneId: 't36' } }),
      undefined,
      NOW,
    )?.doc as SessionDoc;
    const write = sessionWriteForEvent(event(), stored, NOW);
    expect(Object.keys(write?.doc ?? {})).not.toContain('herdrPaneId');
    expect(write?.clearFields).toContain('herdrPaneId');
  });
});

describe('sessionWriteForEvent blocked and failed stops', () => {
  const at = (minute: number) =>
    `2026-10-12T12:${String(minute).padStart(2, '0')}:00.000Z`;
  function apply(
    stored: SessionDoc | undefined,
    minute: number,
    overrides: Partial<SessionEventV1>,
  ) {
    const write = sessionWriteForEvent(
      event({ occurredAt: at(minute), ...overrides }),
      stored,
      at(minute),
    );
    if (!write) throw new Error('expected a write');
    const doc = { ...stored, ...write.doc } as Record<string, unknown>;
    for (const field of write.clearFields) delete doc[field];
    return doc as unknown as SessionDoc;
  }
  const blocked = (reason: 'permission' | 'question') => ({
    kind: 'blocked' as const,
    summary: undefined,
    blocked: { reason },
  });

  it('applies a block on top of the stored doc and keeps when it began', () => {
    const working = apply(undefined, 0, {});
    const first = apply(working, 1, blocked('permission'));
    expect(first).toMatchObject({
      liveness: 'blocked',
      blocked: { reason: 'permission', since: at(1) },
      turns: 3,
    });
    expect(apply(first, 2, blocked('question')).blocked).toEqual({
      reason: 'question',
      since: at(1),
    });
  });

  it('stores what the latest block asks, and keeps it when a terminal only adds its address', () => {
    const working = apply(undefined, 0, {});
    const first = apply(working, 1, {
      ...blocked('question'),
      blocked: { reason: 'question', ask: 'Which one?' },
    });
    expect(first.blocked?.ask).toBe('Which one?');
    const placed = apply(first, 2, {
      ...blocked('question'),
      blocked: { reason: 'question', standing: true },
      herdrPane: { paneId: 't1' },
    });
    expect(placed.blocked?.ask).toBe('Which one?');
    expect(
      apply(placed, 3, blocked('permission')).blocked?.ask,
    ).toBeUndefined();
  });

  it('stores an open question beside the work that goes on', () => {
    const asked = apply(apply(undefined, 0, {}), 1, {
      kind: 'tool',
      blocked: { reason: 'question', since: at(1), ask: 'North or south?' },
    });
    const stopped = apply(asked, 2, {
      kind: 'stop',
      blocked: { reason: 'question', since: at(1), standing: true },
    });
    expect(stopped).toMatchObject({
      liveness: 'blocked',
      blocked: { reason: 'question', since: at(1), ask: 'North or south?' },
    });
    expect(apply(stopped, 3, { kind: 'prompt' }).blocked).toBeUndefined();
  });

  it('tells an open question from the approval shown above it', () => {
    const question = { reason: 'question', since: at(1) } as const;
    const asked = apply(apply(undefined, 0, {}), 1, {
      kind: 'tool',
      blocked: { ...question, ask: 'North or south?' },
    });
    const approval = apply(asked, 5, {
      ...blocked('permission'),
      blocked: { reason: 'permission', since: at(5), ask: 'Bash: git push' },
    });
    expect(approval.blocked).toEqual({
      reason: 'permission',
      since: at(5),
      ask: 'Bash: git push',
    });
    const approved = apply(approval, 6, {
      kind: 'tool',
      blocked: { ...question, standing: true },
    });
    expect(approved.blocked).toEqual(question);
    // A second question has its own time and text.
    expect(
      apply(asked, 7, {
        kind: 'tool',
        blocked: { reason: 'question', since: at(7), ask: 'Up or down?' },
      }).blocked,
    ).toEqual({ reason: 'question', since: at(7), ask: 'Up or down?' });
  });

  it.each([
    'prompt',
    'tool',
    'heartbeat',
    'stop',
    'stop-failed',
    'end',
  ] as const)('clears a block on %s', (kind) => {
    const stored = apply(apply(undefined, 0, {}), 1, blocked('permission'));
    const next = apply(stored, 2, { kind });
    expect(next.liveness).not.toBe('blocked');
    expect(next.blocked).toBeUndefined();
  });

  it('keeps a failed stop through the end and clears it on the next turn', () => {
    const failed = apply(undefined, 0, {
      kind: 'stop-failed',
      stopFailure: { reason: 'rate_limit' },
    });
    expect(failed).toMatchObject({
      liveness: 'idle',
      stopFailure: { reason: 'rate_limit', at: at(0) },
    });
    expect(apply(failed, 1, { kind: 'end' }).stopFailure).toBeDefined();
    expect(apply(failed, 1, { kind: 'prompt' }).stopFailure).toBeUndefined();
    expect(
      apply(apply(undefined, 0, { kind: 'end' }), 1, {
        kind: 'end',
        stopFailure: { reason: 'rate_limit' },
      }),
    ).toMatchObject({
      liveness: 'ended',
      stopFailure: { reason: 'rate_limit', at: at(1) },
    });
  });
});
