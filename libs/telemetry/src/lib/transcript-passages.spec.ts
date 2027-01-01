import { describe, expect, it } from 'vitest';

import {
  indexedFile,
  outputPassages,
  PASSAGE_MAX_CHARS,
  passageReader,
} from './transcript-passages';
import type { TranscriptTimelineEvent } from './transcript-timeline';

const read = (events: TranscriptTimelineEvent[]) => [
  ...passageReader({ subagent: false })(events),
];

describe('passageReader', () => {
  it('labels each passage and joins an output to its call', () => {
    expect(
      read([
        {
          kind: 'text',
          role: 'user',
          text: 'why?',
          timestamp: '2027-01-01T10:00:00-08:00',
        },
        { kind: 'text', role: 'user', text: '<system-reminder>x' },
        {
          kind: 'tool_use',
          callId: 'c1',
          name: 'Bash',
          inputJson: '{"command":"ls"}',
        },
        { kind: 'tool_result', callId: 'c1', isError: true, content: 'denied' },
        { kind: 'tool_result', callId: 'c9', content: 'fine' },
        { kind: 'result', subtype: 'success', isError: false },
        {
          kind: 'sidechain-group',
          events: [{ kind: 'text', role: 'assistant', text: 'found it' }],
        },
      ]),
    ).toEqual([
      {
        position: 0,
        part: 0,
        kind: 'user',
        subagent: false,
        at: '2027-01-01T18:00:00.000Z',
        text: 'why?',
      },
      {
        position: 1,
        part: 0,
        kind: 'injected',
        subagent: false,
        text: '<system-reminder>x',
      },
      {
        position: 2,
        part: 0,
        kind: 'call',
        subagent: false,
        tool: 'Bash',
        call: 'c1',
        text: '{"command":"ls"}',
      },
      {
        position: 3,
        part: 0,
        kind: 'error',
        subagent: false,
        tool: 'Bash',
        call: 'c1',
        text: 'denied',
      },
      {
        position: 4,
        part: 0,
        kind: 'output',
        subagent: false,
        call: 'c9',
        text: 'fine',
      },
      {
        position: 5,
        part: 0,
        kind: 'assistant',
        subagent: true,
        text: 'found it',
      },
    ]);
  });

  it('numbers passages the same however the events are batched', () => {
    const events: TranscriptTimelineEvent[] = [
      { kind: 'tool_use', callId: 'c', name: 'Read', inputJson: '{}' },
      { kind: 'tool_result', callId: 'c', content: 'body' },
    ];
    const reader = passageReader({ subagent: false });
    expect([...reader(events.slice(0, 1)), ...reader(events.slice(1))]).toEqual(
      read(events),
    );
  });
});

describe('text', () => {
  const texts = (raw: string) =>
    outputPassages(raw, false).map(({ text }) => text);

  it('keeps all of a long output, with a match across a boundary whole', () => {
    const needle = 'Unbound finish identity';
    const raw =
      'a b '.repeat(PASSAGE_MAX_CHARS / 4 - 3) +
      needle +
      ' c d'.repeat(PASSAGE_MAX_CHARS);
    const pieces = texts(raw);
    expect(pieces.some((piece) => piece.includes(needle))).toBe(true);
    expect(pieces.every((piece) => piece.length <= PASSAGE_MAX_CHARS)).toBe(
      true,
    );
    expect(pieces.at(-1)?.endsWith(' c d')).toBe(true);
    expect(pieces.reduce((sum, piece) => sum + piece.length, 0)).toBe(
      raw.length + (pieces.length - 1) * 200,
    );
  });

  it('never splits a character', () => {
    for (const shift of ['', 'x']) {
      const pieces = texts(shift + '😀 '.repeat(PASSAGE_MAX_CHARS));
      expect(Buffer.from(pieces.join('')).toString()).not.toContain('\ufffd');
    }
  });

  it('replaces encoded data, and drops a passage of nothing else', () => {
    expect(texts(`see ${'iVBORw0KGgo'.repeat(60)}== done`)).toEqual([
      'see [binary data] done',
    ]);
    expect(texts('iVBORw0KGgo'.repeat(60))).toEqual([]);
    expect(texts(`\u0000 \ud83d`)).toEqual([' \ufffd']);
  });
});

describe('indexedFile', () => {
  const id = '3a3a2074-bcd9-44a9-a692-292f19b60d7e';
  it.each([
    [`hosts/pike/claude-code/${id}/${id}.jsonl`, 'pike', false, 'transcript'],
    [
      `hosts/pike/claude-code/${id}/subagents/agent-a1.jsonl`,
      'pike',
      true,
      'transcript',
    ],
    [
      `hosts/pike/claude-code/${id}/tool-results/toolu_1.txt`,
      'pike',
      false,
      'output',
    ],
    [`hosts/worf/openclaw/${id}/${id}.jsonl`, 'worf', false, 'transcript'],
    [`hosts/worf/opencode/${id}/${id}.json`, 'worf', false, 'transcript'],
    [`runs/o/r#1/r2/codex/${id}.jsonl`, 'o/r#1/r2', false, 'transcript'],
    [`runs/o/r#1/opencode/${id}.export.json`, 'o/r#1', false, 'transcript'],
    [
      `runs/o/r#1/claude-code/subagents/${id}--subagent--a1.jsonl`,
      'o/r#1',
      true,
      'transcript',
    ],
    [
      `runs/o/r#1/claude-code/${id}/tool-results/b1.txt`,
      'o/r#1',
      false,
      'output',
    ],
  ])('reads %s', (name, place, subagent, content) => {
    expect(indexedFile(name)).toMatchObject({
      session: id,
      place,
      subagent,
      content,
    });
  });

  it.each([
    `hosts/worf/openclaw/${id}/trace.jsonl`,
    `hosts/pike/antigravity/${id}/conversation.db`,
    `runs/o/r#1/antigravity/${id}.export.json`,
    `hosts/pike/claude-code/${id}/subagents/agent-a1.meta.json`,
    `hosts/pike/claude-code/${id}/subagents/model-calls/calls.jsonl`,
    `hosts/pike/claude-code/${id}/tool-results/shot.png`,
    'elsewhere/file.jsonl',
  ])('leaves out %s', (name) => {
    expect(indexedFile(name)).toBeUndefined();
  });
});
