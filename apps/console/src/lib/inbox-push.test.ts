import type { Firestore } from '@google-cloud/firestore';
import { describe, expect, it, vi } from 'vitest';

vi.mock('./inbox-notifications-data', () => ({
  loadNotificationSnapshotFor: vi.fn(),
}));
vi.mock('./orchestrator-runtime', () => ({
  createOrchestratorRuntime: vi.fn(),
}));

import type { InboxNotificationSnapshot } from './inbox-notifications';
import {
  INBOX_PUSH_SEND_OPTIONS,
  InboxPushStore,
  pushSubscriptionSchema,
} from './inbox-push';

const subscription = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/test',
  keys: { p256dh: 'A'.repeat(87), auth: 'B'.repeat(22) },
};
function snapshot(time: number, ids = ['old']): InboxNotificationSnapshot {
  return {
    principalId: 'user',
    observedAt: time,
    available: true,
    sourceTimes: { queue: time, activity: time, native: time },
    decisions: ids.map((id) => ({
      id,
      generation: 'park',
      title: `Title for ${id}`,
      decision: `Decision text for ${id}`,
    })),
  };
}
function fixture() {
  const docs = new Map<string, unknown>();
  let tail = Promise.resolve();
  const query = {
    query: true,
    get: async () => ({
      size: docs.size,
      docs: Array.from(docs, ([id, data]) => ({
        ref: { id },
        data: () => structuredClone(data),
      })),
    }),
  };
  const firestore = {
    collection: () => ({
      doc: (id: string) => ({
        id,
        get: async () => ({ data: () => structuredClone(docs.get(id)) }),
      }),
      limit: () => query,
    }),
    runTransaction: (fn: (tx: unknown) => Promise<unknown>) => {
      const result = tail.then(() =>
        fn({
          get: async (ref: { id: string; query?: true }) =>
            ref.query
              ? query.get()
              : { data: () => structuredClone(docs.get(ref.id)) },
          set: (ref: { id: string }, data: unknown) => {
            docs.set(ref.id, structuredClone(data));
          },
          delete: (ref: { id: string }) => {
            docs.delete(ref.id);
          },
        }),
      );
      tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  } as unknown as Firestore;
  const store = new InboxPushStore(firestore);
  const revision = () =>
    (
      Array.from(docs.values())[0] as {
        browsers: Record<string, { revision: string }>;
      }
    ).browsers;
  return {
    store,
    docs,
    revision: () => Object.values(revision())[0].revision,
  };
}
async function subscribe(store: InboxPushStore, now: number) {
  const revision = await store.begin('user', 'login', subscription);
  await store.activate('user', subscription.endpoint, revision, snapshot(now));
}
describe('durable Inbox push delivery', () => {
  it('sends a short-lived notice with high urgency so idle devices wake for it', () => {
    expect(INBOX_PUSH_SEND_OPTIONS).toMatchObject({ TTL: 60, urgency: 'high' });
  });
  it('a server activation still running after its tab closes cannot undo revoke', async () => {
    const { store } = fixture();
    const revision = await store.begin('user', 'login', subscription);
    await store.remove('user', subscription.endpoint);
    await expect(
      store.activate(
        'user',
        subscription.endpoint,
        revision,
        snapshot(Date.now()),
      ),
    ).rejects.toThrow('superseded');
    expect(await store.status('user', subscription.endpoint)).toBe(false);
  });
  it('rejects arbitrary URLs and malformed browser key material', () => {
    expect(pushSubscriptionSchema.safeParse(subscription).success).toBe(true);
    for (const endpoint of [
      'http://fcm.googleapis.com/x',
      'https://localhost/x',
      'https://fcm.googleapis.com.evil.test/x',
      'https://user@fcm.googleapis.com/x',
      'https://fcm.googleapis.com:8443/x',
    ])
      expect(
        pushSubscriptionSchema.safeParse({ ...subscription, endpoint }).success,
      ).toBe(false);
  });
  it('baselines quietly, consumes one attempt across overlapping ticks, and honors revoke', async () => {
    const { store, docs, revision } = fixture();
    const now = Date.now();
    await subscribe(store, now);
    const rev = revision();
    expect(
      await store.claim(
        'user',
        subscription.endpoint,
        rev,
        snapshot(now + 1),
        now + 1,
      ),
    ).toBeUndefined();
    const fresh = snapshot(now + 2, ['old', 'new']);
    const claims = await Promise.all(
      [1, 2].map(() =>
        store.claim('user', subscription.endpoint, rev, fresh, now + 2),
      ),
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(JSON.stringify(claims.find(Boolean)).length).toBeLessThan(250);
    expect(JSON.stringify(claims.find(Boolean))).not.toContain('Decision text');
    expect(JSON.stringify(Array.from(docs.values()))).not.toContain(
      'Decision text',
    );
    vi.spyOn(Date, 'now').mockReturnValue(now + 3);
    const receive = () =>
      store.receive('user', subscription.endpoint, now + 2, fresh, true);
    expect(await receive()).toMatchObject({
      decisions: [{ id: 'new', generation: 'park' }],
      refresh: false,
    });
    expect(await receive()).toBeUndefined();
    vi.restoreAllMocks();
    await store.remove('user', subscription.endpoint);
    expect(
      await store.claim(
        'user',
        subscription.endpoint,
        rev,
        snapshot(now + 3, ['later']),
        now + 3,
      ),
    ).toBeUndefined();
  });
  it('accepts a check-in long after the send, and carries what was never received into the next send', async () => {
    const { store, revision } = fixture();
    const start = Date.now();
    const minutes = (n: number) => start + n * 60_000;
    await subscribe(store, start);
    const rev = revision();
    const tick = (n: number, ids: string[]) =>
      store.claim(
        'user',
        subscription.endpoint,
        rev,
        snapshot(minutes(n), ids),
        minutes(n),
      );
    const receive = async (n: number) =>
      (
        await store.receive(
          'user',
          subscription.endpoint,
          minutes(n),
          snapshot(minutes(n), ['old', 'a', 'c', 'd']),
          true,
        )
      )?.decisions.map(({ id }) => id);

    expect(await tick(5, ['old', 'a', 'b'])).toBeDefined();
    // Nobody received it, and with nothing new it is not sent again.
    expect(await tick(10, ['old', 'a', 'b'])).toBeUndefined();
    // "b" was resolved meanwhile; "old" was the quiet baseline.
    expect(await tick(15, ['old', 'a', 'c'])).toBeDefined();
    expect(await receive(5)).toBeUndefined();
    vi.spyOn(Date, 'now').mockReturnValue(minutes(19));
    expect(await receive(15)).toEqual(['a', 'c']);
    expect(await receive(15)).toBeUndefined();
    vi.restoreAllMocks();
    // Received decisions are not carried again.
    expect(await tick(20, ['old', 'a', 'c', 'd'])).toBeDefined();
    expect(await receive(20)).toEqual(['d']);
  });
  describe('after a displayed decision resolves', () => {
    const start = Date.now();
    const minutes = (n: number) => start + n * 60_000;
    async function displayed(
      ids: string[],
      endpoint = subscription.endpoint,
      canRefresh = true,
    ) {
      const { store, revision } = fixture();
      const rev = await store.begin('user', 'login', {
        ...subscription,
        endpoint,
      });
      await store.activate('user', endpoint, rev, snapshot(start));
      expect(revision()).toBe(rev);
      const tick = (n: number, now: string[]) =>
        store.claim(
          'user',
          endpoint,
          rev,
          snapshot(minutes(n), now),
          minutes(n),
        );
      const receive = async (n: number, now: string[], at = n) => {
        const result = await store.receive(
          'user',
          endpoint,
          minutes(n),
          snapshot(minutes(at), now),
          canRefresh,
        );
        return (
          result && {
            ids: result.decisions.map(({ id }) => id),
            refresh: result.refresh,
          }
        );
      };
      expect(await tick(5, ids)).toMatchObject({ refresh: false });
      expect(await receive(5, ids)).toEqual({ ids, refresh: false });
      return { store, tick, receive, endpoint };
    }

    it('refreshes to what remains, then closes, once each', async () => {
      const { tick, receive } = await displayed(['a', 'b']);
      expect(await tick(10, ['a', 'b'])).toBeUndefined();
      expect(await tick(15, ['b'])).toMatchObject({ refresh: true });
      expect(await receive(15, ['b'])).toEqual({ ids: ['b'], refresh: true });
      expect(await tick(20, ['b'])).toBeUndefined();
      expect(await tick(25, [])).toMatchObject({ refresh: true });
      // Never received: a phone that is off gets no repeat every tick.
      expect(await tick(30, [])).toBeUndefined();
      expect(await receive(25, [], 31)).toEqual({ ids: [], refresh: true });
      expect(await tick(35, [])).toBeUndefined();
    });
    it('holds a missed announcement for the next one instead of a refresh', async () => {
      const { tick, receive } = await displayed(['a', 'c']);
      // The device never checks in for "b".
      expect(await tick(10, ['a', 'b', 'c'])).toMatchObject({ refresh: false });
      expect(await tick(15, ['b', 'c'])).toMatchObject({ refresh: true });
      expect(await receive(15, ['b', 'c'])).toEqual({
        ids: ['c'],
        refresh: true,
      });
      expect(await tick(20, ['b', 'c', 'd'])).toMatchObject({ refresh: false });
      expect(await receive(20, ['b', 'c', 'd'])).toEqual({
        ids: ['b', 'd'],
        refresh: false,
      });
      expect(await tick(25, ['b', 'c', 'd', 'e'])).toBeDefined();
      expect(await receive(25, ['b', 'c', 'd', 'e'])).toMatchObject({
        ids: ['e'],
      });
    });
    it('never refreshes a worker that does not support it', async () => {
      const { tick } = await displayed(
        ['a', 'b'],
        subscription.endpoint,
        false,
      );
      expect(await tick(10, ['b'])).toBeUndefined();
      expect(await tick(15, [])).toBeUndefined();
    });
    it('sends nothing for a notification the user dismissed', async () => {
      const { store, tick, endpoint } = await displayed(['a']);
      await store.dismiss('user', endpoint, minutes(1));
      await store.dismiss('user', endpoint, minutes(5));
      expect(await tick(10, [])).toBeUndefined();
    });
    it('ignores a dismissal of an earlier notification', async () => {
      const { store, tick, endpoint } = await displayed(['a']);
      await store.dismiss('user', endpoint, minutes(1));
      expect(await tick(10, [])).toMatchObject({ refresh: true });
    });
    it('keeps the display when the new decision resolves before it is shown', async () => {
      const { tick, receive } = await displayed(['a']);
      expect(await tick(10, ['a', 'b'])).toMatchObject({ refresh: false });
      expect(await receive(10, ['a'])).toEqual({ ids: ['a'], refresh: true });
    });
    it('does not clear on sources older than the last observation', async () => {
      const { tick, receive } = await displayed(['a', 'b']);
      expect(await tick(4, [])).toBeUndefined();
      expect(await tick(15, ['b'])).toMatchObject({ refresh: true });
      expect(await receive(15, [], 14)).toBeUndefined();
    });
    it('sends a closing push only where the push service allows silent ones', async () => {
      const { tick } = await displayed(
        ['a', 'b'],
        'https://web.push.apple.com/test',
      );
      expect(await tick(10, ['b'])).toMatchObject({ refresh: true });
      expect(await tick(15, [])).toBeUndefined();
    });
  });
  it('drops resolved pending decisions, refuses stale sources and fences renewed consent', async () => {
    const { store, revision } = fixture();
    const now = Date.now();
    await subscribe(store, now);
    const rev = revision();
    await store.claim(
      'user',
      subscription.endpoint,
      rev,
      snapshot(now + 1, ['first']),
      now + 1,
    );
    expect(
      await store.claim(
        'user',
        subscription.endpoint,
        rev,
        snapshot(now + 2, ['pending']),
        now + 2,
      ),
    ).toBeUndefined();
    expect(
      await store.claim(
        'user',
        subscription.endpoint,
        rev,
        snapshot(now + 60002, []),
        now + 60002,
      ),
    ).toBeUndefined();
    expect(
      await store.claim(
        'user',
        subscription.endpoint,
        rev,
        snapshot(now, ['stale']),
        now + 60002,
      ),
    ).toBeUndefined();
    await subscribe(store, now);
    expect(
      await store.claim(
        'user',
        subscription.endpoint,
        rev,
        snapshot(now + 4, ['new']),
        now + 4,
      ),
    ).toBeUndefined();
    await store.remove('user', subscription.endpoint, rev);
    expect(await store.status('user', subscription.endpoint)).toBe(true);
  });
  it('gives a browser endpoint to the principal that last enabled or checked in with it', async () => {
    const { store, docs } = fixture();
    const other = {
      ...subscription,
      endpoint: 'https://fcm.googleapis.com/fcm/send/other',
    };
    // Each sign-in used to mint a new principal; the same phone then held a
    // copy under both, and the earlier copy could never check in.
    await store.begin('earlier', 'login', subscription);
    await store.begin('earlier', 'login', other);
    const legacy = new Map(docs);
    await store.begin('current', 'login', subscription);
    expect(await store.status('earlier', subscription.endpoint)).toBe(false);
    expect(await store.status('earlier', other.endpoint)).toBe(true);
    expect(await store.status('current', subscription.endpoint)).toBe(true);

    // Duplicates written before this rule are released at check-in.
    for (const [id, data] of legacy) docs.set(id, data);
    expect(await store.status('earlier', subscription.endpoint)).toBe(true);
    await store.release('current', subscription.endpoint);
    expect(await store.status('earlier', subscription.endpoint)).toBe(false);
    expect(await store.status('earlier', other.endpoint)).toBe(true);
    expect(await store.status('current', subscription.endpoint)).toBe(true);

    // A check-in releases only an endpoint the caller holds live; knowing
    // another principal's endpoint is not enough to unsubscribe it.
    await store.release('earlier', other.endpoint);
    await store.release('current', other.endpoint);
    expect(await store.status('earlier', other.endpoint)).toBe(true);
    await store.begin('current', 'login', other);
    await store.begin('earlier', 'login', subscription);
    expect(await store.status('current', subscription.endpoint)).toBe(false);
    // A principal left with no browsers keeps no document.
    expect(docs.size).toBe(2);
    await store.remove('earlier', subscription.endpoint);
    expect(docs.size).toBe(1);
  });
  it('keeps the subscriber collection within the capacity delivery can read', async () => {
    const { store, docs } = fixture();
    for (let user = 0; user < 20; user++)
      await store.begin(`user-${user}`, 'login', {
        ...subscription,
        endpoint: `https://fcm.googleapis.com/fcm/send/${user}`,
      });
    await expect(store.begin('another', 'login', subscription)).rejects.toThrow(
      'capacity exceeded',
    );
    // An existing principal can still renew within capacity.
    await store.begin('user-0', 'login', subscription);
    expect(await store.status('user-0', subscription.endpoint)).toBe(true);
    // A new principal taking over an earlier sign-in's only browser leaves
    // the count unchanged, so the transfer succeeds at capacity.
    await store.begin('user-0-again', 'login', {
      ...subscription,
      endpoint: 'https://fcm.googleapis.com/fcm/send/1',
    });
    expect(docs.size).toBe(20);
    expect(
      await store.status(
        'user-0-again',
        'https://fcm.googleapis.com/fcm/send/1',
      ),
    ).toBe(true);
    // A collection already past capacity (written before this guard) fails
    // loudly instead of letting an unseen copy survive.
    docs.set('extra', { userId: 'extra', login: 'login', browsers: {} });
    await expect(
      store.release('user-0', subscription.endpoint),
    ).rejects.toThrow('capacity exceeded');
  });
});
