import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { fromOpenCode } from '@assistant-ui/trajectory/convert';
import { describe, expect, it } from 'vitest';

import {
  parseTranscriptTimeline,
  RENDERABLE_TRANSCRIPT_AGENTS,
} from './transcript-timeline';

// Projected from native CLI logs and an OpenCode 2.6.6 sanitized export.
// Only retain structural fields. Replace text, paths, arguments, outputs,
// IDs and times with constants. Pi uses the existing sanitized resume probe.
const clips = {
  'claude-code': 'timeline-claude.jsonl',
  codex: 'timeline-codex.jsonl',
  antigravity: 'timeline-antigravity.jsonl',
  opencode: 'timeline-opencode.json',
  pi: 'pi-session.jsonl',
  openclaw: 'timeline-openclaw.jsonl',
  goose: 'timeline-goose.jsonl',
};
function clip(agent: keyof typeof clips) {
  return readFileSync(join(__dirname, 'fixtures', clips[agent]), 'utf8');
}

describe('native transcript corpus', () => {
  it('covers every renderable harness', () => {
    expect(Object.keys(clips).sort()).toEqual(
      [...RENDERABLE_TRANSCRIPT_AGENTS].sort(),
    );
  });
  it.each([
    'claude-code',
    'codex',
    'antigravity',
    'opencode',
    'openclaw',
    'goose',
  ] as const)('preserves the %s conversation and tool pairing', (agent) => {
    const { events, hadUnparseableLines } = parseTranscriptTimeline(
      clip(agent),
      agent,
    );
    expect(hadUnparseableLines).toBe(false);
    const call = events[1];
    if (call.kind !== 'tool_use') throw new Error('Missing tool call');
    expect(call.callId).toBeTruthy();
    expect(events).toMatchObject([
      { kind: 'text', role: 'user', text: 'Inspect file' },
      {
        kind: 'tool_use',
        name: expect.any(String),
        inputJson: expect.stringContaining('demo'),
      },
      { kind: 'tool_result', callId: call.callId, content: 'contents' },
      { kind: 'text', role: 'assistant', text: 'Done' },
      ...(agent === 'opencode'
        ? [{ kind: 'result', subtype: 'succeeded' }]
        : []),
    ]);
  });
  it('keeps resumed Pi turns in order and omits system instructions', () => {
    expect(parseTranscriptTimeline(clip('pi'), 'pi')).toMatchObject({
      hadUnparseableLines: false,
      events: [
        'local prompt',
        'local reply',
        'resume prompt',
        'local reply',
      ].map((text, i) => ({
        kind: 'text',
        role: i % 2 ? 'assistant' : 'user',
        text,
      })),
    });
  });
  it('preserves execution time on identified OpenCode calls', () => {
    const raw = clip('opencode');
    const { events } = parseTranscriptTimeline(raw, 'opencode');
    expect(events[1]).toMatchObject({
      callId: 'call',
      name: 'read',
      timestamp: '1970-01-01T00:00:02.000Z',
    });
  });

  it('agrees with the upstream converter on OpenCode call identity, arguments and output', () => {
    const raw = clip('opencode');
    const [, call, result] = parseTranscriptTimeline(raw, 'opencode').events;
    if (call.kind !== 'tool_use' || result.kind !== 'tool_result') {
      throw new Error('Expected an OpenCode tool call and its result');
    }
    // Version 0.1.4 uses creation time. Keep the execution-time check above
    // independent until assistant-ui/assistant-ui#11645 ships.
    const [session] = fromOpenCode(JSON.parse(raw)).trajectories;
    expect(session.steps.flatMap((step) => step.actions ?? [])).toMatchObject([
      {
        action_id: call.callId,
        name: call.name,
        arguments: JSON.parse(call.inputJson),
        output: [{ type: 'text', text: result.content }],
        end_time: result.timestamp,
      },
    ]);
  });
});
