// @vitest-environment node

import type { RunResult } from '@agent-lcars/orchestrator';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  handoffSummaryConfig,
  summarizeHumanNeeded,
} from './human-needed-summary';

const warn = vi.hoisted(() => vi.fn());
vi.mock('@agent-lcars/logging', () => ({ logger: { warn } }));

const actions = [
  { text: 'Send the result back to resume work.' },
  {
    text: 'Inspect the deployment first.',
    command: 'deployctl status --target production',
  },
];
const result: RunResult = {
  ok: true,
  summary: 'park',
  message:
    'Human must run `deployctl status --target production`, then send the result back to resume work. Do not deploy yet.',
};
const fetchMock = vi.fn();
function response(value: unknown) {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify(value) } }],
    }),
  );
}
beforeEach(() => {
  vi.stubEnv(
    'AGENT_LCARS_HANDOFF_SUMMARY_URL',
    'https://summary.example.test/v1/chat/completions',
  );
  vi.stubEnv('AGENT_LCARS_HANDOFF_SUMMARY_API_KEY', 'test-only-key');
  vi.stubEnv('AGENT_LCARS_HANDOFF_SUMMARY_MODEL', 'small-summary-model');
  vi.stubGlobal('fetch', fetchMock.mockReset());
  warn.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('human-needed summarization', () => {
  it('preserves the full handoff and prioritizes exact commands in a bounded pass', async () => {
    fetchMock.mockResolvedValue(response({ actions }));
    expect(await summarizeHumanNeeded(result)).toEqual({
      ...result,
      humanNeededActions: [actions[1], actions[0]],
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://summary.example.test/v1/chat/completions');
    expect(JSON.parse(init.body)).toMatchObject({
      model: 'small-summary-model',
      reasoning_effort: 'none',
      response_format: { type: 'json_schema' },
      messages: [
        { role: 'system', content: expect.any(String) },
        { role: 'user', content: result.message },
      ],
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('shortens local inference to preserve settlement headroom and skips exhausted claims', async () => {
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation(() => new AbortController().signal);
    const now = new Date('2026-10-25T00:00:00Z');
    fetchMock.mockResolvedValue(response({ actions }));
    try {
      await summarizeHumanNeeded(result, {
        deadline: now.getTime() + 10_000,
        now: () => now,
      });
      expect(timeout).toHaveBeenCalledWith(5_000);
      fetchMock.mockClear();
      await expect(
        summarizeHumanNeeded(result, {
          deadline: now.getTime() + 5_000,
          now: () => now,
        }),
      ).rejects.toMatchObject({ reason: 'timeout' });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      timeout.mockRestore();
    }
  });

  it.each(['pull-request', 'no-op', 'runner-failed'])(
    'does not spend a model call on %s',
    async (summary) => {
      expect(await summarizeHumanNeeded({ ...result, summary })).toEqual({
        ...result,
        summary,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('does not summarize a missing message or an unconfigured deployment', async () => {
    expect(await summarizeHumanNeeded({ ok: true, summary: 'park' })).toEqual({
      ok: true,
      summary: 'park',
    });
    vi.stubEnv('AGENT_LCARS_HANDOFF_SUMMARY_URL', '');
    vi.stubEnv('AGENT_LCARS_HANDOFF_SUMMARY_API_KEY', '');
    vi.stubEnv('AGENT_LCARS_HANDOFF_SUMMARY_MODEL', '');
    expect(await summarizeHumanNeeded(result)).toBe(result);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { output: { actions: [actions[0]] }, reason: 'invalid-summary' },
    {
      output: { actions: [...actions, ...actions] },
      reason: 'invalid-summary',
    },
    {
      output: { actions: [{ text: 'x'.repeat(401) }, actions[0]] },
      reason: 'invalid-summary',
    },
    {
      output: { actions: [{ text: 'Extra field', execute: true }, actions[0]] },
      reason: 'invalid-summary',
    },
    { output: null, reason: 'invalid-summary' },
  ])(
    'rejects unsafe or malformed output as $reason: $output',
    async ({ output, reason }) => {
      fetchMock.mockResolvedValue(response(output));
      await expect(summarizeHumanNeeded(result)).rejects.toMatchObject({
        reason,
      });
      expect(warn).toHaveBeenCalledWith(
        `agent-lcars: human-needed summary unavailable (${reason}); preserving full handoff`,
      );
    },
  );

  const fenced = {
    ...result,
    message: [
      'Human ask: restart the exporter, then run `git status`.',
      '',
      '1. On the host:',
      '',
      '   ```bash',
      '   cd /srv/exporter',
      '   rm -rf ./cache/tmp',
      '   systemctl restart exporter',
      '   ```',
    ].join('\n'),
  };
  it.each([
    'git status',
    'systemctl restart exporter',
    'cd /srv/exporter\nrm -rf ./cache/tmp',
  ])('keeps a command the handoff gives as code: %s', async (command) => {
    fetchMock.mockResolvedValue(
      response({ actions: [{ text: 'Run it.', command }, actions[0]] }),
    );
    expect(
      (await summarizeHumanNeeded(fenced)).humanNeededActions?.[0],
    ).toEqual({ text: 'Run it.', command });
  });

  it.each([
    ['a blank', ''],
    ['a placeholder', 'N/A'],
    ['an invented command', 'deployctl apply --force'],
    ['handoff prose', 'restart the exporter'],
    ['a shortened command', 'rm -rf ./cache'],
  ])(
    'drops %s from the command field and keeps the action',
    async (_, command) => {
      fetchMock.mockResolvedValue(
        response({ actions: [{ text: 'Do it.', command }, actions[0]] }),
      );
      expect((await summarizeHumanNeeded(fenced)).humanNeededActions).toEqual([
        { text: 'Do it.' },
        actions[0],
      ]);
    },
  );

  it.each([
    ['a comment marker', '  ```\n# rm -rf ./cache\n  ```', 'rm -rf ./cache'],
    ['the first characters', '  ```\ngit status\n  ```', 't status'],
  ])(
    'never strips %s from an under-indented line',
    async (_, message, command) => {
      fetchMock.mockResolvedValue(
        response({ actions: [{ text: 'Run it.', command }, actions[0]] }),
      );
      expect(
        (await summarizeHumanNeeded({ ...result, message })).humanNeededActions,
      ).toEqual([{ text: 'Run it.' }, actions[0]]);
    },
  );

  it.each([
    ['an under-indented line', '  ```\ngit status\n  ```'],
    ['CRLF line endings', '```\r\ncd /srv\r\ngit status\r\n```\r\n'],
  ])('keeps a whole command from a block with %s', async (_, message) => {
    const command = 'git status';
    fetchMock.mockResolvedValue(
      response({ actions: [{ text: 'Run it.', command }, actions[0]] }),
    );
    expect(
      (await summarizeHumanNeeded({ ...result, message }))
        .humanNeededActions?.[0],
    ).toEqual({ text: 'Run it.', command });
  });

  it('rejects content that is not JSON as an invalid summary', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({ choices: [{ message: { content: 'not JSON' } }] }),
      ),
    );
    await expect(summarizeHumanNeeded(result)).rejects.toMatchObject({
      reason: 'invalid-summary',
    });
  });

  it.each([
    {
      failure: () =>
        Promise.reject(new DOMException('timed out', 'TimeoutError')),
      reason: 'timeout',
    },
    {
      failure: () => Promise.reject(new TypeError('fetch failed')),
      reason: 'upstream-unavailable',
    },
    {
      failure: async () =>
        new Response('sensitive upstream response', { status: 500 }),
      reason: 'upstream-unavailable',
    },
    {
      failure: async () =>
        new Response('sensitive upstream response', { status: 503 }),
      reason: 'upstream-unavailable',
    },
    {
      failure: async () => new Response('slow down', { status: 429 }),
      reason: 'upstream-unavailable',
    },
    {
      failure: async () => new Response('bad key', { status: 401 }),
      reason: 'upstream-refused',
    },
    {
      failure: async () => new Response(null, { status: 404 }),
      reason: 'upstream-refused',
    },
    {
      failure: async () => new Response('not JSON'),
      reason: 'invalid-response',
    },
    { failure: async () => new Response(null), reason: 'invalid-response' },
  ])(
    'reports $reason when the summary service fails',
    async ({ failure, reason }) => {
      fetchMock.mockImplementation(failure);
      await expect(summarizeHumanNeeded(result)).rejects.toMatchObject({
        reason,
      });
      // Only the bounded reason is logged, never the upstream body.
      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0]).toEqual([
        `agent-lcars: human-needed summary unavailable (${reason}); preserving full handoff`,
      ]);
    },
  );

  it('reports a timeout that interrupts the response body', async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new DOMException('timed out', 'TimeoutError'));
      },
    });
    fetchMock.mockResolvedValue(new Response(body));
    await expect(summarizeHumanNeeded(result)).rejects.toMatchObject({
      reason: 'timeout',
    });
  });

  it.each(['single chunk', 'multiple chunks'])(
    'cancels an oversized response (%s) and preserves the original handoff',
    async (shape) => {
      const cancel = vi.fn();
      const encoded = new TextEncoder().encode(
        JSON.stringify({
          ignored: 'x'.repeat(70_000),
          choices: [{ message: { content: JSON.stringify({ actions }) } }],
        }),
      );
      let offset = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (offset === encoded.length) {
              controller.close();
              return;
            }
            const end = Math.min(
              encoded.length,
              offset + (shape === 'single chunk' ? encoded.length : 1024),
            );
            controller.enqueue(encoded.subarray(offset, end));
            offset = end;
          },
          cancel,
        },
        { highWaterMark: 0 },
      );
      fetchMock.mockResolvedValue(new Response(body));
      await expect(summarizeHumanNeeded(result)).rejects.toMatchObject({
        reason: 'invalid-response',
      });
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it('rejects extra choices instead of accepting only the first', async () => {
    const choice = { message: { content: JSON.stringify({ actions }) } };
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ choices: [choice, choice] })),
    );
    await expect(summarizeHumanNeeded(result)).rejects.toMatchObject({
      reason: 'invalid-response',
    });
  });

  it('cancels an HTTP error body without reading it', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    fetchMock.mockResolvedValue(new Response(body, { status: 503 }));
    await expect(summarizeHumanNeeded(result)).rejects.toMatchObject({
      reason: 'upstream-unavailable',
    });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('fails startup configuration for incomplete or insecure endpoint settings', () => {
    expect(() =>
      handoffSummaryConfig({ AGENT_LCARS_HANDOFF_SUMMARY_MODEL: 'model' }),
    ).toThrow(/all three/);
    for (const url of [
      'http://summary.example.test',
      'https://user:secret@summary.example.test',
    ]) {
      expect(() =>
        handoffSummaryConfig({
          AGENT_LCARS_HANDOFF_SUMMARY_URL: url,
          AGENT_LCARS_HANDOFF_SUMMARY_MODEL: 'model',
          AGENT_LCARS_HANDOFF_SUMMARY_API_KEY: 'test',
        }),
      ).toThrow(/HTTPS/);
    }
  });
});
