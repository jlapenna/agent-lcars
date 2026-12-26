import { describe, expect, it } from 'vitest';

import { getTranscriptAdapter } from './transcript-adapter';
import type { SessionAgent } from './types';

// These harnesses append to one transcript across a compaction and a resume.
// OpenCode does not: its plugin keeps what a compaction drops
// (apps/telemetry-watcher/src/lib/hook/plugin-reports.spec.ts).
const at = '2026-12-26T10:00:00.000Z';
const HARNESSES: {
  agent: SessionAgent;
  start: object[];
  tool: (id: string) => object;
  /** Lines the CLI writes when it compacts, and when it resumes. */
  boundaries: Record<string, object[]>;
}[] = [
  {
    agent: 'claude-code',
    start: [],
    tool: (id) => ({
      type: 'assistant',
      sessionId: 's',
      uuid: id,
      timestamp: at,
      message: {
        id,
        role: 'assistant',
        content: [{ type: 'tool_use', id, name: 'Read', input: {} }],
      },
    }),
    boundaries: {
      compaction: [
        {
          type: 'system',
          subtype: 'compact_boundary',
          sessionId: 's',
          uuid: 'boundary',
          parentUuid: null,
          timestamp: at,
        },
        {
          type: 'user',
          isCompactSummary: true,
          sessionId: 's',
          uuid: 'summary',
          timestamp: at,
          message: { role: 'user', content: 'Summary' },
        },
      ],
      resume: [
        {
          type: 'user',
          sessionId: 's',
          uuid: 'resumed',
          timestamp: at,
          message: { role: 'user', content: 'Go on' },
        },
      ],
    },
  },
  {
    agent: 'codex',
    start: [{ type: 'session_meta', timestamp: at, payload: { id: 's' } }],
    tool: (id) => ({
      type: 'response_item',
      timestamp: at,
      payload: {
        type: 'custom_tool_call',
        call_id: id,
        name: 'read',
        input: 'demo',
      },
    }),
    boundaries: {
      // The replacement history can repeat calls that were counted already.
      compaction: [
        {
          type: 'compacted',
          timestamp: at,
          payload: {
            message: 'Summary',
            replacement_history: [
              { type: 'custom_tool_call', call_id: 'a', name: 'read' },
            ],
          },
        },
      ],
      resume: [
        {
          type: 'event_msg',
          timestamp: at,
          payload: { type: 'task_started', turn_id: 'resumed' },
        },
      ],
    },
  },
  {
    agent: 'antigravity',
    start: [],
    tool: (id) => ({
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      step_index: id.charCodeAt(0),
      created_at: at,
      tool_calls: [{ name: 'view_file', args: {} }],
      status: 'DONE',
    }),
    // No recorded transcript shows a line for a compaction.
    boundaries: {
      resume: [
        {
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          step_index: 99,
          created_at: at,
          content: '<USER_REQUEST>Go on</USER_REQUEST>',
          status: 'DONE',
        },
      ],
    },
  },
  {
    agent: 'pi',
    start: [{ type: 'session', version: 3, id: 's', timestamp: at, cwd: '/w' }],
    tool: (id) => ({
      type: 'message',
      id,
      timestamp: at,
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id, name: 'read', arguments: {} }],
      },
    }),
    boundaries: {
      compaction: [
        { type: 'compaction', id: 'x', timestamp: at, summary: 'Summary' },
      ],
      resume: [
        {
          type: 'message',
          id: 'resumed',
          timestamp: at,
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'Go on' }],
          },
        },
      ],
    },
  },
];

describe('tool counts of a session that goes on', () => {
  it.each(
    HARNESSES.flatMap(({ boundaries, ...harness }) =>
      Object.entries(boundaries).map(([name, lines]) => ({
        ...harness,
        name,
        lines,
      })),
    ),
  )('$agent keeps them after a $name', ({ agent, start, tool, lines }) => {
    const reduction = getTranscriptAdapter(agent)?.open(
      '/brain/s/.system_generated/logs/transcript.jsonl',
    );
    const count = () =>
      Object.values(reduction?.read()[0]?.toolCallCounts ?? {});
    const push = (records: object[]) => {
      for (const record of records) reduction?.push(JSON.stringify(record));
    };
    push([...start, tool('a'), tool('b')]);
    expect(count()).toEqual([2]);
    push(lines);
    expect(count()).toEqual([2]);
    push([tool('c')]);
    expect(count()).toEqual([3]);
  });
});
