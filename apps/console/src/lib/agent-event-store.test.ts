import type { AgentEventSubscription } from '@agent-lcars/work';
import { Firestore } from '@google-cloud/firestore';
import { describe, expect, it } from 'vitest';

import {
  type AgentEventSubscriptionStore,
  FirestoreAgentEventSubscriptionStore,
  MemoryAgentEventSubscriptionStore,
} from './agent-event-store';

function subscription(
  id: string,
  overrides: Partial<AgentEventSubscription> = {},
): AgentEventSubscription {
  return {
    id,
    key: 'lcars:session:watched',
    source: 'lcars:session',
    target: { type: 'session', sessionId: 'session-a', host: 'pike' },
    createdAt: '2026-11-25T11:00:00.000Z',
    ...overrides,
  };
}

const emulatorHost = process.env['FIRESTORE_EMULATOR_HOST'];
if (process.env['REQUIRE_FIRESTORE_EMULATOR'] === '1' && !emulatorHost)
  throw new Error('Firestore emulator required');

const stores: [string, (() => AgentEventSubscriptionStore) | undefined][] = [
  ['memory', () => new MemoryAgentEventSubscriptionStore()],
  [
    'Firestore',
    emulatorHost
      ? () => {
          const firestore = new Firestore({
            projectId: `demo-agent-events-${Date.now()}-${Math.random().toString(36).slice(2)}`,
            host: emulatorHost,
            ssl: false,
          });
          return new FirestoreAgentEventSubscriptionStore(() => firestore);
        }
      : undefined,
  ],
];

describe.each(stores)('%s agent event subscription store', (_name, make) => {
  it.skipIf(make === undefined)(
    'atomically remembers only explicit deletion and invalidates replay on rewatch',
    async () => {
      const store = make!();
      const watch = { ...subscription('a'), scopedDelivery: true as const };
      const now = Date.parse(watch.createdAt);
      await store.create(watch);
      expect(await store.delete(watch.id, 'stale', now)).toBe(false);
      expect(
        await store.deletedRegistration('pike', watch.id, now),
      ).toBeUndefined();
      expect(await store.delete(watch.id, watch.createdAt, now)).toBe(true);
      expect(await store.deletedRegistration('pike', watch.id, now + 1)).toBe(
        watch.createdAt,
      );
      expect(
        await store.deletedRegistration('other', watch.id, now),
      ).toBeUndefined();
      expect(
        await store.deletedRegistration('pike', watch.id, now + 3600000),
      ).toBeUndefined();
      const next = { ...watch, createdAt: new Date(now + 2000).toISOString() };
      await store.create(next);
      await store.settleRouted(next, 'terminal', true);
      expect(
        await store.deletedRegistration('pike', watch.id, now + 3000),
      ).toBeUndefined();
    },
  );

  it.skipIf(make === undefined)(
    'persists concurrent receipts on exactly the caller’s watches and rejects conflicting confirmations',
    async () => {
      const store = make!();
      const target = {
        type: 'session',
        sessionId: 'writer',
        host: 'pike',
      } as const;
      const key = 'github:issue:example/repo#1';
      const watch = subscription('writer', {
        key,
        source: 'github:issue',
        target,
        excludeSelf: true,
      });
      await store.create(watch);
      await store.create({
        ...watch,
        id: 'peer',
        target: { ...target, host: 'other' },
      });
      const operations = [
        '9484cc36-699b-4e19-b52b-ffbf60ef6004',
        'b963b6f7-a569-4b7c-a89e-44643fbe65c0',
      ];
      await Promise.all(
        operations.map((operation) =>
          store.recordComment(target, { key, operation }, 10),
        ),
      );
      for (const [i, operation] of operations.entries())
        await store.recordComment(
          target,
          { key, operation, commentId: String(i + 1) },
          20,
        );
      const confirmed = { key, operation: operations[0], commentId: '1' };
      expect(await store.recordComment(target, confirmed, 30)).toBe(true);
      await expect(
        store.recordComment(target, { ...confirmed, commentId: '9' }, 40),
      ).rejects.toThrow('another comment');
      expect(
        (await store.get('writer'))?.commentReceipts
          ?.map((r) => r.commentId)
          .sort(),
      ).toEqual(['1', '2']);
      expect((await store.get('peer'))?.commentReceipts).toBeUndefined();
      const stale = { key, operation: '738d14d7-332e-4121-96c5-a77b615ec005' };
      await store.recordComment(target, stale, 100);
      expect(await store.recordComment(target, stale, 60100)).toBe(false);
      expect(
        await store.recordComment(target, { ...stale, commentId: '3' }, 60101),
      ).toBe(false);
      expect(await store.recordComment(target, confirmed, 60101)).toBe(true);
    },
    // Concurrent emulator transactions can wait for a lock timeout before retrying.
    60_000,
  );
  it.skipIf(make === undefined)(
    'creates once and returns the stored subscription on a repeat',
    async () => {
      const store = make!();
      const first = subscription('a', { kinds: ['ended'], until: 'ended' });
      expect(await store.create(first)).toEqual({
        subscription: first,
        created: true,
      });
      const repeat = await store.create({
        ...first,
        createdAt: '2026-11-25T12:00:00.000Z',
      });
      expect(repeat).toEqual({ subscription: first, created: false });
      expect(await store.get('a')).toEqual(first);
      // No optional field is stored as undefined.
      expect(await store.get('a')).not.toHaveProperty('routedEventIds');
      expect(await store.get('missing')).toBeUndefined();
    },
  );

  it.skipIf(make === undefined)(
    'queries by host, session and key',
    async () => {
      const store = make!();
      await store.create(subscription('a'));
      await store.create(
        subscription('b', {
          key: 'lcars:session:other',
          target: { type: 'session', sessionId: 'session-b', host: 'pike' },
        }),
      );
      await store.create(
        subscription('c', {
          target: { type: 'session', sessionId: 'session-c', host: 'laforge' },
        }),
      );
      await store.create(
        subscription('w', { target: { type: 'work', workId: 'W1' } }),
      );
      const ids = (list: AgentEventSubscription[]) =>
        list.map(({ id }) => id).sort();
      expect(ids(await store.listForHost('pike'))).toEqual(['a', 'b']);
      expect(ids(await store.listForHost('pike', 'session-b'))).toEqual(['b']);
      expect(ids(await store.listForHost('pike', 'session-c'))).toEqual([]);
      expect(ids(await store.listForKey('lcars:session:watched'))).toEqual([
        'a',
        'c',
        'w',
      ]);
      expect(ids(await store.listForKeyPrefix('lcars:session:wat'))).toEqual([
        'a',
        'c',
        'w',
      ]);
      expect(await store.listForKeyPrefix('github:pr:elsewhere/repo#')).toEqual(
        [],
      );
      expect(await store.countForSession('session-a')).toBe(1);
      expect(await store.countForSession('session-z')).toBe(0);
      expect(ids(await store.listForWork('W1'))).toEqual(['w']);
      expect(ids(await store.listForWork('W2'))).toEqual([]);
    },
  );

  it.skipIf(make === undefined)(
    'records routed events and removes an ended subscription',
    async () => {
      const store = make!();
      const watch = subscription('a');
      await store.create(watch);
      await store.settleRouted(watch, 'event-1', false);
      await store.settleRouted(watch, 'event-2', false);
      await store.settleRouted(watch, 'event-1', false);
      expect((await store.get('a'))?.routedEventIds).toEqual([
        'event-2',
        'event-1',
      ]);
      await store.settleRouted(watch, 'event-3', true);
      expect(await store.get('a')).toBeUndefined();
      // A removed subscription stays removed.
      await store.settleRouted(watch, 'event-4', false);
      expect(await store.get('a')).toBeUndefined();
    },
  );

  it.skipIf(make === undefined)(
    'keeps fallback only when the last Outline subscription is undeliverable',
    async () => {
      const store = make!();
      const documentId = '00000000-0000-4000-8000-000000000001';
      const key = `outline:doc:${documentId}`;
      const outline = (id: string) =>
        subscription(id, { key, source: 'outline:doc' });

      expect(await store.outlineFallbackEligible(documentId)).toBe(false);
      await store.create(outline('a'));
      await store.create(outline('b'));
      await store.settleRouted(outline('a'), 'notice-1', true, true);
      expect(await store.listForKey(key)).toHaveLength(1);
      await store.delete('b');
      expect(await store.outlineFallbackEligible(documentId)).toBe(false);

      await store.create(outline('a'));
      await store.settleRouted(outline('a'), 'notice-2', true, true);
      expect(await store.outlineFallbackEligible(documentId)).toBe(true);
      await store.create(outline('a'));
      await store.settleRouted(outline('a'), 'notice-3', true);
      expect(await store.outlineFallbackEligible(documentId)).toBe(false);
    },
  );

  it.skipIf(make === undefined)(
    'reports whether a delete removed anything',
    async () => {
      const store = make!();
      await store.create(subscription('a'));
      expect(await store.delete('a')).toBe(true);
      expect(await store.delete('a')).toBe(false);
    },
  );
});

it('bounds receipt history per host and preserves legacy 404s', async () => {
  const store = new MemoryAgentEventSubscriptionStore();
  for (let i = 0; i < 129; i++) {
    const watch = subscription(String(i));
    await store.create({ ...watch, scopedDelivery: true });
    await store.delete(watch.id, watch.createdAt, i);
  }
  expect(await store.deletedRegistration('pike', '0', 129)).toBeUndefined();
  expect(await store.deletedRegistration('pike', '1', 129)).toBeDefined();
  const legacy = subscription('legacy');
  await store.create(legacy);
  await store.delete(legacy.id, legacy.createdAt, 130);
  expect(
    await store.deletedRegistration('pike', legacy.id, 131),
  ).toBeUndefined();
});
