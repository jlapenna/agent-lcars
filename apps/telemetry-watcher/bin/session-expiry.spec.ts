import { ISSUE_AGENT_SESSION_RETENTION_DAYS } from '@agent-lcars/telemetry';
import { describe, expect, it, vi } from 'vitest';

import { settleItemSessionExpiry } from './session-expiry';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

/** An item whose single run `r-<first session>` owns `sessionIds`; the
 *  fake lookup below resolves sessions by run id through `bySession`. */
const owned = new Map<string, string[]>();
function item(state: string, sessionIds: string[]) {
  const runId = `run-${sessionIds.join('-') || 'none'}`;
  owned.set(runId, sessionIds);
  return { id: 'ITEM', state, runs: [{ runId }] };
}
const sessionIds = vi.fn(async (runIds: readonly string[]) =>
  runIds.flatMap((runId) => owned.get(runId) ?? []),
);

describe('settleItemSessionExpiry', () => {
  const now = new Date('2026-10-05T00:00:00.000Z');
  const horizon = new Date(
    now.getTime() + ISSUE_AGENT_SESSION_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();

  it.each(['done', 'failed', 'canceled'])(
    'stamps every session of a %s item with close time plus the issue-agent retention',
    async (state) => {
      const fetchImpl = vi
        .fn()
        .mockResolvedValue(json(item(state, ['s1', 's2'])));
      const setExpiry = vi.fn().mockResolvedValue(true);

      const result = await settleItemSessionExpiry('ITEM', {
        bearer: 'tok',
        consoleUrl: 'https://console.test',
        now,
        fetchImpl,
        setExpiry,
        sessionIds,
      });

      expect(fetchImpl).toHaveBeenCalledWith(
        'https://console.test/api/work/v1/items/ITEM',
        { headers: { authorization: 'Bearer tok' } },
      );
      expect(setExpiry.mock.calls).toEqual([
        ['s1', horizon],
        ['s2', horizon],
      ]);
      expect(result).toEqual({
        itemId: 'ITEM',
        state,
        expireAt: horizon,
        sessions: ['s1', 's2'],
      });
    },
  );

  it.each(['running', 'parked'])(
    'clears expireAt when the item is %s again by the time the workflow runs',
    async (state) => {
      const setExpiry = vi.fn().mockResolvedValue(true);

      const result = await settleItemSessionExpiry('ITEM', {
        bearer: 'tok',
        fetchImpl: vi.fn().mockResolvedValue(json(item(state, ['s1']))),
        setExpiry,
        sessionIds,
      });

      expect(setExpiry).toHaveBeenCalledWith('s1', null);
      expect(result.expireAt).toBeNull();
    },
  );

  it('reports only sessions whose doc still exists', async () => {
    const setExpiry = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    const result = await settleItemSessionExpiry('ITEM', {
      bearer: 'tok',
      fetchImpl: vi.fn().mockResolvedValue(json(item('done', ['gone', 's2']))),
      setExpiry,
      sessionIds,
    });

    expect(result.sessions).toEqual(['s2']);
  });

  it('fails the run, touching nothing, when the session lookup fails', async () => {
    const setExpiry = vi.fn();
    await expect(
      settleItemSessionExpiry('ITEM', {
        bearer: 'tok',
        fetchImpl: vi.fn().mockResolvedValue(json(item('done', ['s1']))),
        setExpiry,
        sessionIds: vi.fn().mockRejectedValue(new Error('UNAVAILABLE')),
      }),
    ).rejects.toThrow('UNAVAILABLE');
    expect(setExpiry).not.toHaveBeenCalled();
  });

  it('fails loudly when the item cannot be read', async () => {
    await expect(
      settleItemSessionExpiry('ITEM', {
        bearer: 'tok',
        fetchImpl: vi.fn().mockResolvedValue(json({}, 401)),
        setExpiry: vi.fn(),
        sessionIds,
      }),
    ).rejects.toThrow('GET /items/ITEM -> 401');
  });
});
