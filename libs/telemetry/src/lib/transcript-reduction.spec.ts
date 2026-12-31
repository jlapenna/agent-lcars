import { describe, expect, it } from 'vitest';

import { getTranscriptAdapter } from './transcript-adapter';

const T = (second: number) =>
  new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();

const TRANSCRIPTS = {
  'claude-code': [
    {
      type: 'user',
      uuid: 'u1',
      sessionId: 's1',
      timestamp: T(1),
      message: { role: 'user', content: 'Fix the importer' },
    },
    {
      type: 'assistant',
      uuid: 'u2',
      sessionId: 's1',
      timestamp: T(2),
      message: {
        id: 'm1',
        role: 'assistant',
        model: 'claude',
        content: [
          {
            type: 'tool_use',
            id: 't1',
            name: 'Bash',
            input: { command: 'ls' },
          },
        ],
        usage: { input_tokens: 5, output_tokens: 7 },
      },
    },
  ],
  codex: [
    { type: 'session_meta', timestamp: T(1), payload: { id: 's1', cwd: '/w' } },
    { type: 'event_msg', timestamp: T(2), payload: { type: 'task_started' } },
    {
      type: 'response_item',
      timestamp: T(3),
      payload: {
        type: 'function_call',
        call_id: 'c1',
        name: 'shell',
        arguments: '{"command":"ls"}',
      },
    },
  ],
  antigravity: [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      session_id: 's1',
      created_at: T(1),
      content: 'Fix the importer',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: T(2),
      input_tokens: 5,
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }],
    },
  ],
  pi: [
    { type: 'session', id: 's1', cwd: '/w', timestamp: T(1) },
    {
      type: 'message',
      timestamp: T(2),
      message: { role: 'user', content: 'Fix the importer' },
    },
    {
      type: 'message',
      timestamp: T(3),
      message: {
        role: 'assistant',
        model: 'pi',
        usage: { input: 5, output: 7 },
        content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: {} }],
      },
    },
  ],
  openclaw: [
    { type: 'openclaw_session', version: 1, sessionId: 's1' },
    { type: 'session', id: 's1', cwd: '/w', timestamp: T(1) },
    {
      type: 'message',
      timestamp: T(3),
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'c1', name: 'exec', arguments: {} }],
      },
    },
  ],
  goose: [
    { type: 'goose_session', version: 1, sessionId: 's1', timestamp: T(1) },
    {
      type: 'message',
      timestamp: T(3),
      message: {
        role: 'assistant',
        content: [
          {
            type: 'toolRequest',
            id: 'c1',
            toolCall: {
              status: 'success',
              value: { name: 'shell', arguments: {} },
            },
          },
        ],
      },
    },
  ],
} as const;

describe('incremental reduction', () => {
  it.each(Object.entries(TRANSCRIPTS))(
    'reads a growing %s session as its transcript so far',
    (agent, records) => {
      const adapter = getTranscriptAdapter(agent as keyof typeof TRANSCRIPTS);
      if (adapter === undefined) throw new Error(`no adapter for ${agent}`);
      const lines = records.map((record) => JSON.stringify(record));
      const reduction = adapter.open();
      lines.forEach((line, index) => {
        reduction.push(line);
        const soFar = reduction.read();
        expect(soFar).toEqual(adapter.reduce(lines.slice(0, index + 1)));
        // OpenClaw's leading record names a session but gives it no start.
        const started = agent !== 'openclaw' || index > 0;
        expect(soFar[0]?.sessionId).toBe(started ? 's1' : undefined);
      });
      const [last] = reduction.read();
      expect(Object.values(last?.toolCallCounts ?? {})).toEqual([1]);
    },
  );

  it('stays rejected once a transcript cannot belong to one session', () => {
    const reduction = getTranscriptAdapter('pi')!.open();
    const header = JSON.stringify(TRANSCRIPTS.pi[0]);
    reduction.push(header);
    expect(reduction.read()).toHaveLength(1);
    reduction.push(header);
    reduction.push(JSON.stringify(TRANSCRIPTS.pi[1]));
    expect(reduction.read()).toEqual([]);
  });
});
