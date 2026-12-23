import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { piAdapter } from './pi-transcript-adapter';
import { adapterFor } from './transcript-adapter';
import { parseTranscriptTimeline } from './transcript-timeline';

// Pi 1.11.0, two local print rounds. System prompt and workspace removed.
const lines = readFileSync(join(__dirname, 'fixtures/pi-session.jsonl'), 'utf8')
  .trim()
  .split('\n');
describe('Pi session JSONL', () => {
  it('reduces both rounds and ignores incomplete trailing writes', () => {
    expect(adapterFor(lines, 'pi.jsonl')).toBe(piAdapter);
    const [summary] = piAdapter.reduce([...lines, '{']);
    expect(summary).toMatchObject({
      agent: 'pi',
      sessionId: 'pi-probe',
      turns: 2,
      title: 'local prompt',
      tokens: { inputTokens: 46, outputTokens: 18 },
    });
    expect(JSON.stringify(summary)).not.toContain('local reply');
    expect(piAdapter.reduce(lines.slice(1))).toEqual([]);
    expect(
      piAdapter.reduce([lines[0].replace('pi-probe', '../wrong')]),
    ).toEqual([]);
  });
  it('correlates bash results, separates cache usage and renders only visible blocks', () => {
    const call = {
      type: 'toolCall',
      id: 'call_1',
      name: 'bash',
      arguments: { command: 'gh pr create' },
    };
    const rows = [
      ...lines,
      JSON.stringify({ type: 'session_info', name: 'Session name' }),
      JSON.stringify({
        type: 'message',
        message: {
          role: 'assistant',
          usage: { cacheRead: 123, cacheWrite: 4 },
          content: [{ type: 'thinking', thinking: 'hidden' }, call],
        },
      }),
      JSON.stringify({
        type: 'message',
        message: {
          role: 'toolResult',
          toolCallId: 'call_1',
          toolName: 'bash',
          isError: false,
          content: [
            { type: 'text', text: 'https://github.com/org/project/pull/45' },
          ],
        },
      }),
    ];
    expect(piAdapter.reduce(rows)[0]).toMatchObject({
      title: 'Session name',
      titleSource: 'declared',
      tokens: { cacheReadTokens: 123, cacheCreationTokens: 4 },
      toolCallCounts: { bash: 1 },
      deliverables: { prNumbers: [45] },
    });
    const { events } = parseTranscriptTimeline(rows.join('\n'), 'pi');
    expect(events.map((e) => e.kind)).toEqual([
      'text',
      'text',
      'text',
      'text',
      'tool_use',
      'tool_result',
    ]);
    expect(JSON.stringify(events)).not.toMatch(/hidden|private system prompt/);
  });
});
