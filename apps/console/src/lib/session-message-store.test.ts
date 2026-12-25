import type { SessionMessage } from '@agent-lcars/work';
import { describe, expect, it, vi } from 'vitest';

import {
  addSessionMessage,
  markSessionMessagePublication,
  MemorySessionMessageStore,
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
      stored = next;
    }
    expect(stored).toHaveLength(SESSION_MESSAGES_KEPT);
    expect(stored[0]?.text).toBe('message 3');
    expect(stored.at(-1)?.text).toBe(`message ${SESSION_MESSAGES_KEPT + 2}`);
  });

  it('refuses a repeated id and a second message while one is pending', () => {
    const [first] = [message(1)];
    expect(addSessionMessage([first], message(1), NOW)).toBe('duplicate');
    expect(addSessionMessage([first], message(2), NOW)).toBe('pending');
    // A minute after its expiry the first no longer holds the slot.
    expect(
      addSessionMessage(
        [first],
        message(2),
        new Date('2026-12-25T12:06:00.000Z'),
      ),
    ).toHaveLength(2);
  });

  it('stores an unpublished message again under its id, and refuses an id with other text', () => {
    const unsent = { ...message(1), outcome: 'unsent' as const };
    const later = new Date('2026-12-25T12:01:00.000Z');
    const retry = message(1, {
      createdAt: later.toISOString(),
      expiresAt: '2026-12-25T12:06:00.000Z',
    });
    // The retry replaces the record, so the session's page shows it once.
    expect(addSessionMessage([unsent], retry, later)).toEqual([retry]);
    // Another message that is still on its way keeps the session's slot.
    expect(addSessionMessage([unsent, message(2)], retry, later)).toBe(
      'pending',
    );
    const edited = message(1, { text: 'edited' });
    expect(addSessionMessage([unsent], edited, later)).toBe('conflict');
    expect(addSessionMessage([message(1)], edited, later)).toBe('conflict');
  });

  it('marks and clears an uncertain publication, which keeps the session slot', () => {
    const marked = markSessionMessagePublication(
      [message(1)],
      message(1).messageId,
      true,
    );
    expect(marked).toEqual([{ ...message(1), publishUncertain: true }]);
    // Nothing to write when it already says so, or names no message.
    expect(
      markSessionMessagePublication(marked!, message(1).messageId, true),
    ).toBeUndefined();
    expect(
      markSessionMessagePublication(marked!, message(2).messageId, true),
    ).toBeUndefined();
    expect(addSessionMessage(marked!, message(2), NOW)).toBe('pending');
    expect(addSessionMessage(marked!, message(1), NOW)).toBe('duplicate');
    expect(
      markSessionMessagePublication(marked!, message(1).messageId, false),
    ).toEqual([message(1)]);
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
});
