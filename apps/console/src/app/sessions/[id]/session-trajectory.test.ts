import {
  parseTranscriptTimeline,
  type TranscriptTimelineEvent,
} from '@agent-lcars/telemetry';
import { toTree } from '@assistant-ui/trajectory/tree';
import { describe, expect, it } from 'vitest';

import { createTreeBuilder, sessionTrajectory } from './session-trajectory';

describe('session trajectory', () => {
  it('matches parallel Codex outputs by ID across updates, including a result arriving for the second call first', () => {
    const raw = ['a', 'b', 'b', 'a']
      .map((id, i) =>
        JSON.stringify({
          type: 'response_item',
          payload:
            i < 2
              ? {
                  type: 'function_call',
                  call_id: id,
                  name: 'shell',
                  arguments: '{}',
                }
              : {
                  type: 'function_call_output',
                  call_id: id,
                  output: 'out ' + id,
                },
        }),
      )
      .join('\n');
    const { events } = parseTranscriptTimeline(raw, 'codex');
    const build = createTreeBuilder();
    expect(events).toHaveLength(4);
    for (const n of [2, 3, 4]) {
      const document = sessionTrajectory(events.slice(0, n))!;
      expect(
        document.trajectories[0].steps.map(
          (s) => s.actions?.[0].output?.[0].text,
        ),
      ).toEqual([n === 4 ? 'out a' : undefined, n >= 3 ? 'out b' : undefined]);
      expect(build(document)).toEqual(toTree(document));
    }
  });
  it('keeps failed OpenCode tools distinct from successful calls', () => {
    const raw = JSON.stringify({
      info: { id: 's' },
      messages: [
        {
          info: { role: 'assistant' },
          parts: [
            {
              type: 'tool',
              tool: 'read',
              state: { status: 'error', error: 'File not found' },
            },
          ],
        },
      ],
    });
    const doc = sessionTrajectory(
      parseTranscriptTimeline(raw, 'opencode').events,
    )!;
    expect(doc.trajectories[0].steps[0].actions?.[0]).toMatchObject({
      errored: true,
      output: [{ text: 'File not found' }],
    });
  });
  it('attaches inline work only to an unambiguous task and keeps orphan output in the original view', () => {
    const task: TranscriptTimelineEvent = {
      kind: 'tool_use',
      name: 'Task',
      inputJson: '{}',
    };
    const sub: TranscriptTimelineEvent = {
      kind: 'sidechain-group',
      events: [{ kind: 'text', role: 'assistant', text: 'nested response' }],
    };
    const output: TranscriptTimelineEvent = {
      kind: 'tool_result',
      content: 'done',
    };
    const doc = sessionTrajectory([task, sub, output])!;
    expect(toTree(doc)?.children.map((node) => node.type)).toEqual([
      'step',
      'subagent',
    ]);
    expect(sessionTrajectory([task, task, sub])).toBeUndefined();
    expect(sessionTrajectory([task, task, output])).toBeUndefined();
    expect(sessionTrajectory([output])).toBeUndefined();
    expect(
      sessionTrajectory([{ ...task, callId: 'one' }, output, output]),
    ).toBeUndefined();
  });
});
