import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import { codexAdapter } from './codex-transcript-adapter';

const fixture = fs
  .readFileSync(path.join(__dirname, 'fixtures', 'codex-session.jsonl'), 'utf8')
  .split('\n');

describe('codexAdapter', () => {
  it('reduces Codex rollout JSONL to summary-only telemetry', () => {
    expect(codexAdapter.reduce(fixture)).toEqual([
      expect.objectContaining({
        sessionId: 'codex-session-1',
        source: 'cli',
        agent: 'codex',
        cwd: '/home/developer/p/members',
        model: 'gpt-5.6',
        permissionMode: 'on-request',
        title: 'Fix telemetry support',
        titleSource: 'inferred',
        turns: 1,
        toolCallCounts: { exec: 1 },
        tokens: {
          inputTokens: 80,
          outputTokens: 30,
          cacheCreationTokens: 0,
          cacheReadTokens: 40,
        },
        lastToolCall: {
          name: 'exec',
          timestamp: '2026-07-20T10:00:04.000Z',
        },
        deliverables: {
          prNumbers: [42],
          commitShas: ['abcdef1234567'],
        },
      }),
    ]);
  });

  it('counts function calls as well as custom tool calls', () => {
    const call = (type: string, name: string) =>
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-07-20T10:00:05.000Z',
        payload: { type, name, call_id: name },
      });
    const [summary] = codexAdapter.reduce([
      ...fixture.filter(Boolean),
      call('function_call', 'exec_command'),
      call('function_call_output', 'exec_command'),
    ]);
    expect(summary.toolCallCounts).toEqual({ exec: 1, exec_command: 1 });
    expect(summary.lastToolCall?.name).toBe('exec_command');
  });

  it('ignores malformed and unknown lines', () => {
    expect(() =>
      codexAdapter.reduce([...fixture, 'not-json', '{"type":"future"}']),
    ).not.toThrow();
  });

  it('records the spawning thread of a subagent rollout, and none on the root', () => {
    const meta = (id: string, source: unknown) =>
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-11-22T16:54:12.416Z',
        payload: { id, source, originator: 'codex_exec' },
      });
    const root = '01a2042d-7822-7d50-b8c9-c89c1a18149c';
    const child = '01a2042d-fcba-7c40-9168-0e667355b84b';
    const spawned = {
      subagent: {
        thread_spawn: {
          parent_thread_id: root,
          depth: 1,
          agent_path: '/root/guidance_a',
          agent_nickname: 'Pascal',
          agent_role: null,
        },
      },
    };

    expect(
      codexAdapter.reduce([meta(child, spawned), meta(root, 'exec')])[0],
    ).toMatchObject({
      sessionId: child,
      parentSessionId: root,
    });
    expect(
      codexAdapter.reduce([meta(root, 'exec')])[0]?.parentSessionId,
    ).toBeUndefined();
    // An unsafe or self-referencing parent is dropped, not persisted.
    const unsafe = {
      subagent: { thread_spawn: { parent_thread_id: '../other' } },
    };
    expect(
      codexAdapter.reduce([meta(child, unsafe)])[0]?.parentSessionId,
    ).toBeUndefined();
    const self = { subagent: { thread_spawn: { parent_thread_id: child } } };
    expect(
      codexAdapter.reduce([meta(child, self)])[0]?.parentSessionId,
    ).toBeUndefined();
  });

  it('returns no summary when session metadata is absent', () => {
    expect(codexAdapter.reduce(['{"type":"event_msg","payload":{}}'])).toEqual(
      [],
    );
  });

  it('drops an unsafe sessionId rather than passing it through', () => {
    expect(
      codexAdapter.reduce([
        JSON.stringify({
          type: 'session_meta',
          payload: { id: '../other-run/hijacked', cwd: '/tmp' },
        }),
      ]),
    ).toEqual([]);
  });

  it('never yields titleSource "declared" — a rollout-derived title is always "inferred", the only tier this adapter can populate (see applySessionTitleOverlay, which relies on producers never claiming the declared/generated tiers they did not earn)', () => {
    const [summary] = codexAdapter.reduce(fixture);
    expect(summary.titleSource).toBe('inferred');
    expect(summary.titleSource).not.toBe('declared');
  });

  it('clamps uncached input at zero for inconsistent upstream totals', () => {
    const lines = fixture.map((line) =>
      line.replace(
        '"input_tokens":120,"cached_input_tokens":40',
        '"input_tokens":20,"cached_input_tokens":40',
      ),
    );

    expect(codexAdapter.reduce(lines)[0].tokens).toEqual({
      inputTokens: 0,
      outputTokens: 30,
      cacheCreationTokens: 0,
      cacheReadTokens: 40,
    });
  });

  it('infers a title from current response_item user inputs, skipping injected repository instructions and environment context', () => {
    const lines = [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: 'codex-current-shape', originator: 'codex_cli' },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: '# AGENTS.md instructions for /repo\n<INSTRUCTIONS>\nignored\n</INSTRUCTIONS>',
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: '<environment_context>\n  <current_date>2026-10-25</current_date>\n</environment_context>',
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Stream large transcripts' }],
        },
      }),
    ];

    expect(codexAdapter.reduce(lines)).toEqual([
      expect.objectContaining({
        sessionId: 'codex-current-shape',
        title: 'Stream large transcripts',
        titleSource: 'inferred',
      }),
    ]);
  });
});
