import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import {
  claudeSubagentSessionId,
  isClaudeSubagentSessionId,
  parentSessionIdOf,
  parseClaudeSubagentPath,
  reduceTranscript,
  reduceTranscriptLines,
  reduceTranscripts,
} from './reducer';

function readFixture(name: string): string {
  return fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
}

describe('reduceTranscript', () => {
  it('binds the native bridge record to its exact session and rejects conflicting identities', () => {
    const raw = readFixture('normal-session.jsonl');
    const bridge = {
      type: 'bridge-session',
      sessionId: 'session-normal-1',
      bridgeSessionId: 'cse_01M3e8hqz5EbT75xWPGsS42j',
    };
    expect(
      reduceTranscript(`${JSON.stringify(bridge)}\n${raw}`)[0].deliverables
        .claudeSessionId,
    ).toBe('session_01M3e8hqz5EbT75xWPGsS42j');
    expect(
      reduceTranscript(
        `${JSON.stringify(bridge)}\n${JSON.stringify({ ...bridge, bridgeSessionId: 'cse_other' })}\n${raw}`,
      )[0].deliverables.claudeSessionId,
    ).toBeUndefined();
    expect(
      reduceTranscript(
        `${JSON.stringify({ ...bridge, isSidechain: true })}\n${raw}`,
      )[0].deliverables.claudeSessionId,
    ).toBeUndefined();
    expect(
      reduceTranscript(
        `${raw}\n${JSON.stringify({ type: 'user', sessionId: 'session-normal-1', message: { role: 'user', content: [{ type: 'text', text: JSON.stringify(bridge) }] } })}`,
      )[0].deliverables.claudeSessionId,
    ).toBeUndefined();
  });
  it('reduces a normal session transcript into a summary', () => {
    const [summary] = reduceTranscript(readFixture('normal-session.jsonl'));

    expect(summary.sessionId).toBe('session-normal-1');
    expect(summary.source).toBe('cli');
    expect(summary.agent).toBe('claude-code');
    expect(summary.cwd).toBe('/home/dev/project');
    expect(summary.branch).toBe('main');
    expect(summary.model).toBe('claude-sonnet-5');
    expect(summary.permissionMode).toBe('default');
    expect(summary.startedAt).toBe('2026-07-10T10:00:00.000Z');
    expect(summary.lastActivityAt).toBe('2026-07-10T10:10:02.000Z');
    expect(summary.turns).toBe(3);
    expect(summary.toolCallCounts).toEqual({ Bash: 2, Edit: 1 });
    expect(summary.tokens).toEqual({
      inputTokens: 450,
      outputTokens: 190,
      cacheCreationTokens: 10,
      cacheReadTokens: 155,
    });
    expect(summary.lastToolCall).toEqual({
      name: 'Bash',
      timestamp: '2026-07-10T10:10:00.000Z',
    });
    expect(summary.title).toBe('Fix flaky login test');
    expect(summary.titleSource).toBe('generated');
    expect(summary.deliverables.prNumbers).toEqual([42]);
    expect(summary.deliverables.qualifiedPRs).toEqual([
      { repo: { owner: 'org', name: 'repo' }, number: 42 },
    ]);
    expect(summary.deliverables.commitShas).toEqual(['abc1234']);
  });

  it('falls back to a truncated first user prompt when no ai-title is present', () => {
    const longPrompt = 'x'.repeat(120);
    const content = [
      JSON.stringify({
        type: 'user',
        isSidechain: false,
        uuid: 'u1',
        timestamp: '2026-07-01T00:00:00.000Z',
        sessionId: 'session-no-title',
        message: {
          role: 'user',
          content: [{ type: 'text', text: longPrompt }],
        },
      }),
    ].join('\n');

    const [summary] = reduceTranscript(content);

    expect(summary.title).toHaveLength(80);
    expect(summary.title?.endsWith('…')).toBe(true);
  });

  it('treats a whitespace-only native title as absent', () => {
    const content = [
      JSON.stringify({
        type: 'user',
        uuid: 'u-whitespace-title',
        timestamp: '2026-07-01T00:00:00.000Z',
        sessionId: 'session-whitespace-title',
        aiTitle: ' \n\t ',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'Use the inferred prompt' }],
        },
      }),
    ].join('\n');

    expect(reduceTranscript(content)[0]).toMatchObject({
      title: 'Use the inferred prompt',
      titleSource: 'inferred',
    });
  });

  it('never yields titleSource "declared" from a transcript — only the local session-metadata annotation overlay (applySessionTitleOverlay, session-title-selection.ts) may set that tier', () => {
    // applySessionTitleOverlay only lets its `generated`/`inferred` overlay
    // candidates compete by checking `summary.titleSource === 'generated'`
    // / `'inferred'` on the reducer's own output. If a transcript ever
    // produced `titleSource: 'declared'` here, that check would silently
    // stop recognizing the summary's own title, and the overlay would
    // wrongly treat it as absent rather than protecting it. Nothing in
    // resolveTitle currently returns 'declared' (aiTitle -> 'generated',
    // first prompt -> 'inferred'), but its return type is the full
    // SessionTitleSource union, so nothing stops a future edit from typing
    // 'declared' by copy-paste error — this pins the invariant at runtime.
    const [aiTitled] = reduceTranscript(readFixture('normal-session.jsonl'));
    expect(aiTitled.titleSource).not.toBe('declared');

    const [promptTitled] = reduceTranscript(
      JSON.stringify({
        type: 'user',
        isSidechain: false,
        uuid: 'u-invariant-inferred',
        timestamp: '2026-07-01T00:00:00.000Z',
        sessionId: 'session-invariant-inferred',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'Only a prompt, no aiTitle' }],
        },
      }),
    );
    expect(promptTitled.titleSource).toBe('inferred');
    expect(promptTitled.titleSource).not.toBe('declared');
  });

  it('ignores unknown line types and malformed JSON instead of throwing', () => {
    expect(() =>
      reduceTranscript(readFixture('session-unknown-line-type.jsonl')),
    ).not.toThrow();

    const [summary] = reduceTranscript(
      readFixture('session-unknown-line-type.jsonl'),
    );

    expect(summary.sessionId).toBe('session-unknown-1');
    expect(summary.turns).toBe(1);
    expect(summary.tokens.inputTokens).toBe(10);
    // The unknown line's timestamp is older than the assistant reply, so the
    // known line's timestamp should win for lastActivityAt.
    expect(summary.lastActivityAt).toBe('2026-07-09T08:00:03.000Z');
  });

  it('folds sidechain (subagent) lines under the parent session', () => {
    const summaries = reduceTranscript(
      readFixture('session-with-subagent.jsonl'),
    );

    expect(summaries).toHaveLength(1);
    const [summary] = summaries;
    expect(summary.sessionId).toBe('session-subagent-1');
    // Only the two top-level assistant turns count, not the subagent's.
    expect(summary.turns).toBe(2);
    // Tool calls from both the parent and the subagent are folded in.
    expect(summary.toolCallCounts).toEqual({ Task: 1, Grep: 1 });
    expect(summary.tokens.inputTokens).toBe(80 + 300 + 50 + 60);
    expect(summary.lastToolCall).toEqual({
      name: 'Grep',
      timestamp: '2026-07-11T09:00:20.000Z',
    });
  });

  it('counts streamed assistant blocks with the same message id once', () => {
    const usage = {
      input_tokens: 100,
      output_tokens: 50,
      cache_creation_input_tokens: 20,
      cache_read_input_tokens: 300,
    };
    const content = [
      {
        type: 'assistant',
        uuid: 'a1-thinking',
        sessionId: 'session-streamed',
        timestamp: '2026-07-21T12:00:00.000Z',
        message: {
          id: 'msg-one-response',
          role: 'assistant',
          content: [{ type: 'thinking', thinking: 'Working…' }],
          usage,
        },
      },
      {
        type: 'assistant',
        uuid: 'a1-tool-one',
        sessionId: 'session-streamed',
        timestamp: '2026-07-21T12:00:01.000Z',
        message: {
          id: 'msg-one-response',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tool-1', name: 'Read' }],
          usage,
        },
      },
      {
        type: 'assistant',
        uuid: 'a1-tool-two',
        sessionId: 'session-streamed',
        timestamp: '2026-07-21T12:00:02.000Z',
        message: {
          id: 'msg-one-response',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tool-2', name: 'Edit' }],
          usage,
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n');

    const [summary] = reduceTranscript(content);

    expect(summary.turns).toBe(1);
    expect(summary.tokens).toEqual({
      inputTokens: 100,
      outputTokens: 50,
      cacheCreationTokens: 20,
      cacheReadTokens: 300,
    });
    expect(summary.toolCallCounts).toEqual({ Read: 1, Edit: 1 });
  });

  it('reduces a resumed session spanning multiple files into one summary keyed by sessionId', () => {
    const summaries = reduceTranscripts([
      readFixture('resumed-session-part1.jsonl'),
      readFixture('resumed-session-part2.jsonl'),
    ]);

    expect(summaries).toHaveLength(1);
    const [summary] = summaries;

    expect(summary.sessionId).toBe('session-resumed-1');
    expect(summary.startedAt).toBe('2026-07-08T07:00:00.000Z');
    expect(summary.lastActivityAt).toBe('2026-07-09T07:30:12.000Z');
    expect(summary.turns).toBe(2);
    expect(summary.toolCallCounts).toEqual({ Read: 1, Bash: 1 });
    expect(summary.branch).toBe('feat/export');
    expect(summary.cwd).toBe(
      '/home/dev/project/.claude/worktrees/export-feature',
    );
    expect(summary.worktree).toBe(
      '/home/dev/project/.claude/worktrees/export-feature',
    );
    expect(summary.title).toBe('Finish CSV export feature');
    expect(summary.deliverables.commitShas).toEqual(['def5678']);
  });

  it('keeps distinct sessionIds within the same file as separate summaries', () => {
    const content = [
      JSON.stringify({
        type: 'user',
        isSidechain: false,
        uuid: 'x1',
        timestamp: '2026-07-01T00:00:00.000Z',
        sessionId: 'session-a',
        message: { role: 'user', content: [{ type: 'text', text: 'hi a' }] },
      }),
      JSON.stringify({
        type: 'user',
        isSidechain: false,
        uuid: 'x2',
        timestamp: '2026-07-01T00:00:00.000Z',
        sessionId: 'session-b',
        message: { role: 'user', content: [{ type: 'text', text: 'hi b' }] },
      }),
    ].join('\n');

    const summaries = reduceTranscript(content);
    const ids = summaries.map((s) => s.sessionId).sort();

    expect(ids).toEqual(['session-a', 'session-b']);
  });

  it('drops lines whose sessionId is not a safe Firestore-doc-ID/GCS-key segment', () => {
    const content = [
      JSON.stringify({
        type: 'user',
        isSidechain: false,
        uuid: 'x1',
        timestamp: '2026-07-01T00:00:00.000Z',
        sessionId: '../other-run/hijacked',
        message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      }),
      JSON.stringify({
        type: 'user',
        isSidechain: false,
        uuid: 'x2',
        timestamp: '2026-07-01T00:00:00.000Z',
        sessionId: 'session-legit',
        message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      }),
    ].join('\n');

    const summaries = reduceTranscript(content);
    const ids = summaries.map((s) => s.sessionId);

    expect(ids).toEqual(['session-legit']);
  });

  it('deduplicates lines with the same uuid across overlapping files', () => {
    const shared = readFixture('resumed-session-part1.jsonl');
    const summaries = reduceTranscripts([shared, shared]);

    expect(summaries).toHaveLength(1);
    expect(summaries[0].turns).toBe(1);
  });

  it('accumulates per-turn costUSD and captures the terminal result line', () => {
    const [summary] = reduceTranscript(
      readFixture('session-with-result.jsonl'),
    );

    expect(summary.totalCostUsd).toBeCloseTo(0.045 + 0.081);
    expect(summary.result).toEqual({ subtype: 'success', isError: false });
    expect(summary.deliverables.prNumbers).toEqual([99]);
  });

  it('floors totalCostUsd at 0 when negative correction lines outweigh charges', () => {
    const content = [
      JSON.stringify({
        type: 'assistant',
        isSidechain: false,
        uuid: 'a1',
        timestamp: '2026-07-16T00:00:00.000Z',
        sessionId: 'session-negative-cost',
        costUSD: 0.02,
        message: { role: 'assistant', content: [] },
      }),
      JSON.stringify({
        type: 'assistant',
        isSidechain: false,
        uuid: 'a2',
        timestamp: '2026-07-16T00:01:00.000Z',
        sessionId: 'session-negative-cost',
        costUSD: -0.05,
        message: { role: 'assistant', content: [] },
      }),
    ].join('\n');

    const [summary] = reduceTranscript(content);

    expect(summary.totalCostUsd).toBe(0);
  });

  it('captures an error_max_turns result line', () => {
    const content = [
      JSON.stringify({
        type: 'user',
        isSidechain: false,
        uuid: 'u1',
        timestamp: '2026-07-16T00:00:00.000Z',
        sessionId: 'session-max-turns',
        message: { role: 'user', content: [{ type: 'text', text: 'Go' }] },
      }),
      JSON.stringify({
        type: 'result',
        subtype: 'error_max_turns',
        is_error: true,
        num_turns: 200,
        sessionId: 'session-max-turns',
        timestamp: '2026-07-16T01:00:00.000Z',
      }),
    ].join('\n');

    const [summary] = reduceTranscript(content);

    expect(summary.result).toEqual({
      subtype: 'error_max_turns',
      isError: true,
    });
  });

  it('omits totalCostUsd entirely when no line ever reported costUSD', () => {
    const [summary] = reduceTranscript(readFixture('normal-session.jsonl'));
    expect(summary).not.toHaveProperty('totalCostUsd');
  });

  it('stamps Claude Code transcripts with their agent', () => {
    const [cliSummary] = reduceTranscript(
      readFixture('session-with-result.jsonl'),
    );
    expect(cliSummary.agent).toBe('claude-code');
  });

  it('ignores a result line missing subtype or is_error rather than throwing', () => {
    const content = JSON.stringify({
      type: 'result',
      sessionId: 'session-malformed-result',
      timestamp: '2026-07-16T00:00:00.000Z',
    });

    expect(() => reduceTranscript(content)).not.toThrow();
    const [summary] = reduceTranscript(content);
    expect(summary).not.toHaveProperty('result');
  });

  it('does not attribute PR URLs merely looked up (e.g. via `gh pr list`) as deliverables', () => {
    const content = [
      JSON.stringify({
        type: 'user',
        isSidechain: false,
        uuid: 'u1',
        timestamp: '2026-07-20T00:00:00.000Z',
        sessionId: 'session-lookup-only',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'Verify deployments for issue #175.' },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        isSidechain: false,
        uuid: 'a1',
        timestamp: '2026-07-20T00:00:05.000Z',
        sessionId: 'session-lookup-only',
        message: {
          model: 'claude-sonnet-5',
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 't1',
              name: 'Bash',
              input: { command: 'gh pr list --state merged --limit 20' },
            },
          ],
          usage: {
            input_tokens: 100,
            output_tokens: 50,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      }),
      JSON.stringify({
        type: 'user',
        isSidechain: false,
        uuid: 'u2',
        timestamp: '2026-07-20T00:00:06.000Z',
        sessionId: 'session-lookup-only',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              content:
                'https://github.com/org/repo/pull/159\n' +
                'https://github.com/org/repo/pull/36\n' +
                'https://github.com/org/repo/pull/34',
            },
          ],
        },
      }),
    ].join('\n');

    const [summary] = reduceTranscript(content);

    expect(summary.deliverables.prNumbers).toEqual([]);
  });
});

describe('Claude API request copies', () => {
  it('counts no copied message and titles the session with its prompt', () => {
    // Recorded from Claude Code 2.1.355 with its text replaced.
    const [summary] = reduceTranscript(
      readFixture('claude-request-copies.jsonl'),
    );
    expect(summary).toMatchObject({
      title: 'Fix the login page.',
      titleSource: 'inferred',
      turns: 2,
      toolCallCounts: { Bash: 1 },
    });
  });

  it('does not title a session with text the CLI added', () => {
    const user = (content: unknown, isMeta = false) =>
      JSON.stringify({
        type: 'user',
        sessionId: 's1',
        isMeta,
        message: { role: 'user', content },
      });
    const [summary] = reduceTranscript(
      [
        user('A skill body.', true),
        user('<command-name>/clear</command-name>'),
        user([{ type: 'text', text: '<system-reminder>\nInstructions' }]),
        user('Fix the login page.'),
      ].join('\n'),
    );
    expect(summary?.title).toBe('Fix the login page.');
  });
});

describe('Claude qualified PR publication invocation', () => {
  it.each([
    ['gh pr create --dry-run', false],
    ['gh pr create --help', false],
    ['echo "gh pr create"', false],
    ['gh pr create --title "--dry-run"', true],
  ])('qualifies only actual creation: %s', (command, creating) => {
    const sessionId = 'publication-invocation';
    const transcript = [
      {
        type: 'assistant',
        uuid: 'a',
        sessionId,
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', name: 'Bash', id: 'call', input: { command } },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'u',
        sessionId,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call',
              content: 'https://github.com/octo/example/pull/42',
            },
          ],
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n');
    const summary = reduceTranscript(transcript)[0];
    expect(summary.deliverables.qualifiedPRs).toEqual(
      creating
        ? [{ repo: { owner: 'octo', name: 'example' }, number: 42 }]
        : undefined,
    );
  });
});

describe('failed Claude publication evidence', () => {
  it('does not qualify a failed result or replay a consumed publication call', () => {
    const rows = [
      {
        type: 'assistant',
        uuid: 'a',
        sessionId: 'failed-create',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              name: 'Bash',
              id: 'create',
              input: { command: 'gh pr create' },
            },
          ],
        },
      },
      ...[true, false].map((is_error, index) => ({
        type: 'user',
        uuid: `u${index}`,
        sessionId: 'failed-create',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'create',
              is_error,
              content: 'https://github.com/octo/example/pull/42',
            },
          ],
        },
      })),
    ];
    const summary = reduceTranscript(
      rows.map((row) => JSON.stringify(row)).join('\n'),
    )[0];
    expect(summary.deliverables.qualifiedPRs).toBeUndefined();
    expect(summary.deliverables.prNumbers).toEqual([42]);
  });
});

describe('parentSessionIdOf', () => {
  it('reads the stored parent, then a Claude subagent id, else none', () => {
    expect(
      parentSessionIdOf({ sessionId: 'child', parentSessionId: 'root' }),
    ).toBe('root');
    expect(parentSessionIdOf({ sessionId: 'root--subagent--a1' })).toBe('root');
    expect(parentSessionIdOf({ sessionId: 'root' })).toBeUndefined();
  });
});

describe('standalone Claude subagent transcripts', () => {
  const parentId = '99929eb3-a69d-45aa-a3fa-2c2d34b0f151';
  const agentId = 'a070d6e9a0f980508';
  const filePath = `/home/runner/.claude/projects/-workspace/${parentId}/subagents/agent-${agentId}.jsonl`;

  it('derives a collision-free child sessionId and reduces subagent turns, model, title, and token usage across real auxiliary lines', () => {
    const expectedId = `${parentId}--subagent--${agentId}`;
    expect(parseClaudeSubagentPath(filePath)).toEqual({
      parentSessionId: parentId,
      agentId,
      sessionId: expectedId,
    });
    expect(isClaudeSubagentSessionId(expectedId)).toBe(true);
    expect(isClaudeSubagentSessionId(parentId)).toBe(false);
    expect(claudeSubagentSessionId(parentId, parentId)).toBeUndefined();
    expect(claudeSubagentSessionId('../bad', agentId)).toBeUndefined();

    const lines = [
      // Real Claude Code 2.1.x auxiliary lines omit `isSidechain` (and
      // `fork-context-ref` uses `parentSessionId` without `sessionId`).
      JSON.stringify({
        type: 'queue-operation',
        operation: 'dequeue',
      }),
      JSON.stringify({
        type: 'fork-context-ref',
        parentSessionId: parentId,
        agentId,
      }),
      JSON.stringify({
        type: 'api-request',
        sessionId: parentId,
        agentId,
        timestamp: '2026-11-15T09:59:59.000Z',
      }),
      JSON.stringify({
        type: 'user',
        sessionId: parentId,
        agentId,
        isSidechain: true,
        uuid: 'u-sub-1',
        timestamp: '2026-11-15T10:00:00.000Z',
        cwd: '/workspace/repo',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'Review changed logic in auth.ts' }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: parentId,
        agentId,
        isSidechain: true,
        uuid: 'a-sub-1',
        timestamp: '2026-11-15T10:00:05.000Z',
        message: {
          id: 'msg-sub-1',
          model: 'claude-opus-5-5',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 't1', name: 'Read' }],
          usage: {
            input_tokens: 2,
            output_tokens: 209,
            cache_creation_input_tokens: 2160,
            cache_read_input_tokens: 6008,
          },
        },
      }),
    ];

    const summaries = reduceTranscriptLines(lines, { filePath });
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      sessionId: expectedId,
      parentSessionId: parentId,
      agent: 'claude-code',
      model: 'claude-opus-5-5',
      turns: 1,
      title: 'Review changed logic in auth.ts',
      titleSource: 'inferred',
      toolCallCounts: { Read: 1 },
      tokens: {
        inputTokens: 2,
        outputTokens: 209,
        cacheCreationTokens: 2160,
        cacheReadTokens: 6008,
      },
    });
  });

  it.each([
    [
      'mismatched parent sessionId',
      { sessionId: 'other-parent', agentId, isSidechain: true },
    ],
    [
      'mismatched agentId',
      { sessionId: parentId, agentId: 'other-agent', isSidechain: true },
    ],
    [
      'non-sidechain record',
      { sessionId: parentId, agentId, isSidechain: false },
    ],
    [
      'sidechain record missing agentId',
      { sessionId: parentId, isSidechain: true },
    ],
    [
      'auxiliary-only file with no sidechain turn',
      { sessionId: parentId, agentId },
    ],
  ])('fails closed on %s inside a subagent file', (_case, overrides) => {
    const line = JSON.stringify({
      type: 'assistant',
      uuid: 'a-bad',
      timestamp: '2026-11-15T10:00:05.000Z',
      ...overrides,
      message: {
        id: 'msg-bad',
        model: 'claude-sonnet-5-5',
        role: 'assistant',
        content: [],
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    });
    expect(reduceTranscriptLines([line], { filePath })).toEqual([]);
  });
});
