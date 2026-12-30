import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { openclawAdapter } from './openclaw-transcript-adapter';
import { piAdapter } from './pi-transcript-adapter';
import { adapterFor } from './transcript-adapter';
import { parseTranscriptTimeline } from './transcript-timeline';

// Structure of an OpenClaw 2026.12.11 session, with its text replaced.
const lines = readFileSync(
  join(__dirname, 'fixtures/timeline-openclaw.jsonl'),
  'utf8',
)
  .trim()
  .split('\n');
const message = (body: object, row: object = {}) =>
  JSON.stringify({ type: 'message', ...row, message: body });
const timeline = (rows: string[]) =>
  parseTranscriptTimeline(rows.join('\n'), 'openclaw').events;

describe('OpenClaw session JSONL', () => {
  it('summarizes a session', () => {
    expect(adapterFor(lines, 'session.jsonl')).toBe(openclawAdapter);
    expect(openclawAdapter.reduce([...lines, '{'])).toMatchObject([
      {
        agent: 'openclaw',
        sessionId: 'session-1',
        cwd: '/project',
        turns: 1,
        title: 'Inspect file',
        titleSource: 'inferred',
        model: 'demo-model',
        toolCallCounts: { read: 1 },
        tokens: {
          inputTokens: 30,
          outputTokens: 12,
          cacheReadTokens: 3,
          cacheCreationTokens: 2,
        },
        lastActivityAt: '2026-12-26T00:00:06.000Z',
      },
    ]);
    expect(JSON.stringify(timeline(lines))).not.toContain('hidden');
  });

  it('needs the leading record, and one session behind it', () => {
    expect(adapterFor(lines.slice(1), 'session.jsonl')).toBe(piAdapter);
    expect(openclawAdapter.reduce(lines.slice(1))).toEqual([]);
    expect(
      openclawAdapter.reduce([
        lines[0].replace('session-1', 'session-2'),
        ...lines.slice(1),
      ]),
    ).toEqual([]);
    expect(openclawAdapter.reduce([...lines, lines[1]])).toEqual([]);
  });

  it('prefers a stored name, then a person, over an internal prompt', () => {
    const [record, header] = lines;
    const heartbeat = message({
      role: 'user',
      content: 'Heartbeat',
      provenance: { kind: 'internal_system' },
    });
    const person = message({ role: 'user', content: 'Fix it' });
    const title = (rows: string[]) => openclawAdapter.reduce(rows)[0]?.title;
    expect(title([record, header, heartbeat])).toBe('Heartbeat');
    expect(title([record, header, heartbeat, person, heartbeat])).toBe(
      'Fix it',
    );
    expect(
      title([
        JSON.stringify({ ...JSON.parse(record), title: 'Importer' }),
        header,
        person,
      ]),
    ).toBe('Importer');
  });

  it('counts a tool that ran inside another tool', () => {
    const rows = [
      ...lines,
      message({
        role: 'custom',
        customType: 'openclaw.nested-tool.v1',
        details: {
          toolCallId: 'nested-1',
          toolName: 'exec',
          input: { command: 'gh pr create' },
          result: {
            content: [
              { type: 'text', text: 'https://github.com/org/project/pull/45' },
              { type: 'image', mimeType: 'image/png', data: 'AAAA' },
            ],
          },
          isError: false,
        },
      }),
    ];
    expect(openclawAdapter.reduce(rows)[0]).toMatchObject({
      toolCallCounts: { read: 1, exec: 1 },
      deliverables: { prNumbers: [45] },
    });
    expect(timeline(rows).slice(-2)).toMatchObject([
      { kind: 'tool_use', callId: 'nested-1', name: 'exec' },
      {
        kind: 'tool_result',
        callId: 'nested-1',
        isError: false,
        content: 'https://github.com/org/project/pull/45\n[image image/png]',
      },
    ]);
  });

  it('counts a message copied by a history rewrite once', () => {
    const copy = JSON.stringify({
      ...JSON.parse(lines[4]),
      id: 'm9',
      supersedesEntryId: 'm3',
    });
    expect(openclawAdapter.reduce([...lines, copy])[0]?.tokens).toEqual(
      openclawAdapter.reduce(lines)[0]?.tokens,
    );
    expect(timeline([...lines, copy])).toEqual(timeline(lines));
  });

  it('keeps the model when OpenClaw writes a message itself', () => {
    const mirror = message({
      role: 'assistant',
      provider: 'openclaw',
      model: 'delivery-mirror',
      content: [{ type: 'text', text: 'Sent' }],
    });
    expect(openclawAdapter.reduce([...lines, mirror])[0]?.model).toBe(
      'demo-model',
    );
  });

  it('shows a failed, aborted or never-started reply', () => {
    expect(
      timeline([
        ...lines,
        message({ role: 'assistant', content: [], stopReason: 'error' }),
        message({ role: 'assistant', content: [], stopReason: 'aborted' }),
        JSON.stringify({
          type: 'custom_message',
          customType: 'run-failed-before-reply',
        }),
      ]).slice(-3),
    ).toMatchObject(
      ['error', 'aborted', 'run-failed-before-reply'].map((subtype) => ({
        kind: 'result',
        subtype,
        isError: true,
      })),
    );
  });
});
