import { codexAdapter } from '@agent-lcars/telemetry';
import { expect, it, vi } from 'vitest';

import { reduceCodexChildTranscript } from './codex-child-transcript';

it('feeds owned Codex child records to the adapter before requesting the next line', () => {
  const reduction = codexAdapter.open();
  const push = vi.spyOn(reduction, 'push');
  const open = vi.spyOn(codexAdapter, 'open').mockReturnValue(reduction);
  const consumed: number[] = [];

  function* lines() {
    yield JSON.stringify({
      type: 'session_meta',
      payload: {
        id: 'child',
        source: { subagent: { thread_spawn: { parent_thread_id: 'parent' } } },
      },
    });
    for (const input_tokens of [1, 2]) {
      yield JSON.stringify({
        type: 'token_usage_record',
        payload: {
          thread_id: 'child',
          thread_token_usage: {
            total_token_usage: { input_tokens, output_tokens: 1 },
          },
        },
      });
      // A buffered reducer can produce the same summary after exhausting the input.
      consumed.push(push.mock.calls.length);
    }
  }

  try {
    expect(reduceCodexChildTranscript(lines, 'child', 'parent')).toMatchObject({
      sessionId: 'child',
      codexUsage: { input: 2 },
    });
    expect(consumed).toEqual([2, 3]);
  } finally {
    open.mockRestore();
  }
});
