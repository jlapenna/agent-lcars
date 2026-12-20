// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { summarizeInboxDecision } from './inbox-summary-model';

const warn = vi.hoisted(() => vi.fn());
vi.mock('@agent-lcars/logging', () => ({ logger: { warn } }));

const fetchMock = vi.fn();
function response(description: string) {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ description }) } }],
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
  vi.restoreAllMocks();
});

describe('inbox decision summarization', () => {
  it('allows the full bounded budget for a background attempt', async () => {
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation(() => new AbortController().signal);
    fetchMock.mockResolvedValue(response('Read the report.'));
    try {
      expect(await summarizeInboxDecision('{}')).toBe('Read the report.');
      expect(timeout).toHaveBeenCalledWith(120_000);
    } finally {
      timeout.mockRestore();
    }
  });

  it('marks a timed-out attempt without logging provider details', async () => {
    fetchMock.mockRejectedValueOnce(
      new DOMException('timed out', 'TimeoutError'),
    );
    await expect(summarizeInboxDecision('{}')).rejects.toMatchObject({
      reason: 'timeout',
    });
    expect(warn).toHaveBeenCalledWith(
      'agent-lcars: inbox decision summary unavailable (timeout); preserving source context',
    );
  });

  it.each([
    {
      failure: async () => new Response('x', { status: 500 }),
      reason: 'upstream-unavailable',
    },
    {
      failure: async () => new Response('x', { status: 429 }),
      reason: 'upstream-unavailable',
    },
    {
      failure: async () => new Response('x', { status: 401 }),
      reason: 'upstream-refused',
    },
    {
      failure: async () => new Response('x'.repeat(65_537)),
      reason: 'invalid-response',
    },
    {
      failure: async () => new Response('not JSON'),
      reason: 'invalid-response',
    },
    { failure: async () => response(''), reason: 'invalid-summary' },
  ])(
    'reports $reason without logging the response',
    async ({ failure, reason }) => {
      fetchMock.mockImplementation(failure);
      await expect(summarizeInboxDecision('{}')).rejects.toMatchObject({
        reason,
      });
      expect(warn.mock.calls).toEqual([
        [
          `agent-lcars: inbox decision summary unavailable (${reason}); preserving source context`,
        ],
      ]);
    },
  );
});
