import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import {
  applySessionAttentionReport,
  MemorySessionAttentionStore,
  SESSION_ATTENTION_LIST_LIMIT,
  type SessionAttentionReport,
} from './session-attention-store';

const NOW = new Date('2026-11-25T12:00:00.000Z');
const report = (
  overrides: Partial<SessionAttentionReport> = {},
): SessionAttentionReport => ({
  sessionId: 's1',
  host: 'pike',
  attention: 'waiting',
  occurredAt: '2026-11-25T11:59:00.000Z',
  now: NOW,
  ...overrides,
});

describe('applySessionAttentionReport', () => {
  it('stores a need with when it began and when it was reported', () => {
    expect(applySessionAttentionReport(undefined, report())).toEqual({
      sessionId: 's1',
      host: 'pike',
      attention: 'waiting',
      since: '2026-11-25T11:59:00.000Z',
      reportedAt: NOW.toISOString(),
    });
  });

  it('clears on none and replaces a wait with a later dialog', () => {
    const current = applySessionAttentionReport(undefined, report());
    if (!current || current === 'ignored') throw new Error('expected a need');
    expect(
      applySessionAttentionReport(
        current,
        report({ attention: 'none', occurredAt: '2026-11-25T11:59:30.000Z' }),
      ),
    ).toBeUndefined();
    expect(
      applySessionAttentionReport(
        current,
        report({
          attention: 'blocked',
          occurredAt: '2026-11-25T11:59:30.000Z',
        }),
      ),
    ).toMatchObject({
      attention: 'blocked',
      since: '2026-11-25T11:59:30.000Z',
    });
  });

  it('refuses a report that began before what stands', () => {
    const current = applySessionAttentionReport(undefined, report());
    if (!current || current === 'ignored') throw new Error('expected a need');
    expect(
      applySessionAttentionReport(
        current,
        report({ attention: 'none', occurredAt: '2026-11-25T11:58:00.000Z' }),
      ),
    ).toBe('ignored');
  });

  it('confirms a standing wait by taking the same report again', () => {
    const current = applySessionAttentionReport(undefined, report());
    if (!current || current === 'ignored') throw new Error('expected a need');
    const later = new Date('2026-11-25T12:15:00.000Z');
    expect(
      applySessionAttentionReport(current, report({ now: later })),
    ).toEqual({ ...current, reportedAt: later.toISOString() });
  });

  it('keeps the terminal of the latest report only', () => {
    const current = applySessionAttentionReport(
      undefined,
      report({ terminal: 't1' }),
    );
    if (!current || current === 'ignored') throw new Error('expected a need');
    expect(current.terminal).toBe('t1');
    // The session moved: the confirmation names where it is now.
    expect(
      applySessionAttentionReport(current, report({ terminal: 't2' })),
    ).toMatchObject({ terminal: 't2', since: current.since });
    // A report that names none leaves none: the old one may be wrong.
    expect(applySessionAttentionReport(current, report())).not.toHaveProperty(
      'terminal',
    );
  });

  it('lets a host clear only the wait it reported', () => {
    const current = applySessionAttentionReport(undefined, report());
    if (!current || current === 'ignored') throw new Error('expected a need');
    expect(
      applySessionAttentionReport(
        current,
        report({
          host: 'laforge',
          attention: 'none',
          occurredAt: '2026-11-25T11:59:30.000Z',
        }),
      ),
    ).toBe('ignored');
    expect(
      applySessionAttentionReport(
        undefined,
        report({ host: 'laforge', attention: 'none' }),
      ),
    ).toBeUndefined();
  });
});

describe('MemorySessionAttentionStore', () => {
  it('lists the newest waits first, up to the limit', async () => {
    const store = new MemorySessionAttentionStore();
    for (let i = 0; i < SESSION_ATTENTION_LIST_LIMIT + 2; i += 1)
      await store.report(
        report({
          sessionId: `s${i}`,
          now: new Date(NOW.getTime() - i * 60_000),
        }),
      );
    const listed = await store.list();
    expect(listed).toHaveLength(SESSION_ATTENTION_LIST_LIMIT);
    expect(listed[0]?.sessionId).toBe('s0');
    expect(
      await store.report(
        report({
          sessionId: 's0',
          attention: 'none',
          occurredAt: NOW.toISOString(),
        }),
      ),
    ).toBe(true);
    expect((await store.list())[0]?.sessionId).toBe('s1');
  });
});
