import type { SessionMessage } from '@agent-lcars/work';
import { describe, expect, it, vi } from 'vitest';

import {
  addSessionMessage,
  MemorySessionMessageStore,
  recordSessionMessagePublication,
  SESSION_MESSAGES_KEPT,
  settleSessionMessage,
  type StoredSessionMessage,
} from './session-message-store';

vi.mock('server-only', () => ({}));

const NOW = new Date('2026-12-25T12:00:00.000Z');
const SESSION = '0b6f3c1e-58a3-4a0e-9d7c-2f4e5a6b7c8d';

function message(index: number, overrides: Partial<SessionMessage> = {}) {
  return {
    messageId: `3f2c1b7e-6a55-4d1e-9c0a-8f1f6f1f${String(index).padStart(4, '0')}`,
    sessionId: SESSION,
    host: 'pike',
    author: 'octocat',
    text: `message ${index}`,
    createdAt: NOW.toISOString(),
    expiresAt: '2026-12-25T12:05:00.000Z',
    ...overrides,
  } satisfies SessionMessage;
}

describe('session message store', () => {
  it('keeps the most recent messages of a session, oldest dropped first', () => {
    let stored: StoredSessionMessage[] = [];
    for (let index = 0; index < SESSION_MESSAGES_KEPT + 3; index += 1) {
      const next = addSessionMessage(
        stored.map((entry) => ({ ...entry, outcome: 'delivered' as const })),
        message(index),
        NOW,
      );
      if (typeof next === 'string') throw new Error(next);
      expect(next.created).toBe('created');
      stored = next.messages;
    }
    expect(stored).toHaveLength(SESSION_MESSAGES_KEPT);
    expect(stored[0]?.text).toBe('message 3');
    expect(stored.at(-1)?.text).toBe(`message ${SESSION_MESSAGES_KEPT + 2}`);
  });

  it('counts a repeated id as one more publication while it is wanted, and refuses a second message meanwhile', () => {
    const first = message(1);
    expect(addSessionMessage([first], message(1), NOW)).toEqual({
      created: 'retry',
      messages: [{ ...first, attempts: 2 }],
    });
    expect(
      addSessionMessage([{ ...first, attempts: 2 }], message(1), NOW),
    ).toEqual({ created: 'retry', messages: [{ ...first, attempts: 3 }] });
    expect(addSessionMessage([first], message(2), NOW)).toBe('pending');
    // At its expiry it is no longer wanted, though its host may still
    // answer for another minute: nothing more is published.
    for (const at of ['2026-12-25T12:05:00.000Z', '2026-12-25T12:07:00.000Z'])
      expect(addSessionMessage([first], message(1), new Date(at))).toBe(
        'duplicate',
      );
    // Nor once it has an outcome.
    expect(
      addSessionMessage([{ ...first, outcome: 'busy' }], message(1), NOW),
    ).toBe('duplicate');
    // A minute after its expiry the first no longer holds the slot.
    expect(
      addSessionMessage(
        [first],
        message(2),
        new Date('2026-12-25T12:06:00.000Z'),
      ),
    ).toMatchObject({ created: 'created', messages: [first, message(2)] });
  });

  it('stores an unpublished message again under its id, and refuses an id with other text', () => {
    const unsent = { ...message(1), outcome: 'unsent' as const };
    const later = new Date('2026-12-25T12:01:00.000Z');
    const retry = message(1, {
      createdAt: later.toISOString(),
      expiresAt: '2026-12-25T12:06:00.000Z',
    });
    // The retry replaces the record, so the session's page shows it once.
    expect(addSessionMessage([unsent], retry, later)).toEqual({
      created: 'created',
      messages: [retry],
    });
    // Another message that is still on its way keeps the session's slot.
    expect(addSessionMessage([unsent, message(2)], retry, later)).toBe(
      'pending',
    );
    const edited = message(1, { text: 'edited' });
    expect(addSessionMessage([unsent], edited, later)).toBe('conflict');
    expect(addSessionMessage([message(1)], edited, later)).toBe('conflict');
  });

  it('leaves a message unsent only when every publication started for it was rejected', () => {
    const id = message(1).messageId;
    const record = (
      current: StoredSessionMessage[],
      result: 'accepted' | 'rejected' | 'uncertain',
    ) => recordSessionMessagePublication(current, id, result, NOW);
    const unsent = {
      outcome: 'unsent' as const,
      settledAt: NOW.toISOString(),
    };
    // The only publication, rejected.
    expect(record([message(1)], 'rejected')).toEqual([
      { ...message(1), rejected: 1, ...unsent },
    ]);
    // One of two: the other is under way, and may leave.
    const two = [{ ...message(1), attempts: 2 }];
    const one = record(two, 'rejected')!;
    expect(one).toEqual([{ ...message(1), attempts: 2, rejected: 1 }]);
    expect(addSessionMessage(one, message(2), NOW)).toBe('pending');
    // Both rejected: nothing left.
    expect(record(one, 'rejected')).toEqual([
      { ...message(1), attempts: 2, rejected: 2, ...unsent },
    ]);
    // The other was accepted, in either order.
    const accepted = record(one, 'accepted')!;
    expect(accepted).toEqual([
      { ...message(1), attempts: 2, rejected: 1, published: true },
    ]);
    expect(record(record(two, 'accepted')!, 'rejected')).toEqual(accepted);
    // The other failed where nobody can tell: it may have left.
    const uncertain = record(two, 'uncertain')!;
    expect(uncertain).toEqual([
      { ...message(1), attempts: 2, publishUncertain: true },
    ]);
    expect(record(uncertain, 'rejected')).toEqual([
      { ...message(1), attempts: 2, rejected: 1, publishUncertain: true },
    ]);
    expect(addSessionMessage(uncertain, message(2), NOW)).toBe('pending');
  });

  it('says a publication is unconfirmed only until one is accepted', () => {
    const id = message(1).messageId;
    const uncertain = recordSessionMessagePublication(
      [message(1)],
      id,
      'uncertain',
      NOW,
    )!;
    expect(uncertain).toEqual([{ ...message(1), publishUncertain: true }]);
    const accepted = recordSessionMessagePublication(
      uncertain,
      id,
      'accepted',
      NOW,
    )!;
    expect(accepted).toEqual([{ ...message(1), published: true }]);
    // Nothing to write when it already says so, names no message, or the
    // message has its outcome.
    for (const [current, result, other] of [
      [uncertain, 'uncertain'],
      [accepted, 'accepted'],
      [accepted, 'uncertain'],
      [accepted, 'accepted', message(2).messageId],
      [[{ ...message(1), outcome: 'delivered' }], 'rejected'],
    ] as const)
      expect(
        recordSessionMessagePublication(current, other ?? id, result, NOW),
      ).toBeUndefined();
  });

  it('records the first outcome only, and only from the message host', () => {
    const base = {
      sessionId: SESSION,
      messageId: message(1).messageId,
      now: NOW,
    };
    expect(
      settleSessionMessage([message(1)], {
        ...base,
        host: 'laforge',
        outcome: 'delivered',
      }),
    ).toBe('missing');
    expect(
      settleSessionMessage([message(2)], {
        ...base,
        host: 'pike',
        outcome: 'delivered',
      }),
    ).toBe('missing');
    const settled = settleSessionMessage([message(1)], {
      ...base,
      host: 'pike',
      outcome: 'undeliverable',
      reason: 'terminal-gone',
    });
    expect(settled).toEqual([
      {
        ...message(1),
        outcome: 'undeliverable',
        reason: 'terminal-gone',
        settledAt: NOW.toISOString(),
      },
    ]);
    expect(
      settleSessionMessage(settled as StoredSessionMessage[], {
        ...base,
        host: 'pike',
        outcome: 'delivered',
      }),
    ).toBe('stands');
  });

  it('lists a session newest first and keeps sessions apart', async () => {
    const store = new MemorySessionMessageStore();
    expect(await store.create(message(1), NOW)).toBe('created');
    await store.settle({
      sessionId: SESSION,
      messageId: message(1).messageId,
      host: 'pike',
      outcome: 'delivered',
      now: NOW,
    });
    expect(await store.create(message(2), NOW)).toBe('created');
    expect((await store.list(SESSION)).map((entry) => entry.text)).toEqual([
      'message 2',
      'message 1',
    ]);
    expect(await store.list('another-session')).toEqual([]);
  });

  it('counts publications and settles them in the store', async () => {
    const store = new MemorySessionMessageStore();
    const id = message(1).messageId;
    expect(await store.create(message(1), NOW)).toBe('created');
    expect(await store.create(message(1), NOW)).toBe('retry');
    expect(await store.recordPublication(SESSION, id, 'rejected', NOW)).toBe(
      false,
    );
    expect(await store.recordPublication(SESSION, id, 'rejected', NOW)).toBe(
      true,
    );
    // Already unsent: a later record changes nothing and claims nothing.
    expect(await store.recordPublication(SESSION, id, 'rejected', NOW)).toBe(
      false,
    );
    expect((await store.list(SESSION))[0]).toMatchObject({
      attempts: 2,
      rejected: 2,
      outcome: 'unsent',
    });
    // Unsent, it is stored anew, counted from one.
    expect(await store.create(message(1), NOW)).toBe('created');
    expect((await store.list(SESSION))[0]).toEqual(message(1));
  });
});
