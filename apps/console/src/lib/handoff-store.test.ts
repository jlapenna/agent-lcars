// @vitest-environment node

import type { HandoffRecord } from '@agent-lcars/work';
import type { Firestore } from '@google-cloud/firestore';
import { describe, expect, it, vi } from 'vitest';

import {
  FirestoreHandoffStore,
  type HandoffStore,
  MemoryHandoffStore,
  SESSION_HANDOFFS_LISTED,
  WORK_HANDOFFS,
} from './handoff-store';

vi.mock('server-only', () => ({}));

const WORK = '01J5Z3K9QX8F0N2B4V6C8D1E3G';
const record = (over: Partial<HandoffRecord> = {}): HandoffRecord => ({
  anchor: { kind: 'github', repo: 'Acme/Widget', issue: 12 },
  to: 'fleet',
  sessionId: 'cli-1',
  host: 'pike',
  agent: 'claude-code',
  by: 'user:operator',
  at: '2026-12-25T12:00:00.000Z',
  ...over,
});

/** The few Firestore calls the store makes, over one collection. */
function fakeFirestore() {
  const docs = new Map<string, Record<string, unknown>>();
  const ref = (id: string) => ({
    id,
    get: async () => ({ exists: docs.has(id), data: () => docs.get(id) }),
    set: async (data: Record<string, unknown>) => void docs.set(id, data),
  });
  const firestore = {
    collection: (name: string) => {
      expect(name).toBe(WORK_HANDOFFS);
      return {
        doc: ref,
        where: (field: string, op: string, value: unknown) => {
          expect(op).toBe('==');
          return {
            get: async () => ({
              docs: [...docs.values()]
                .filter((data) => data[field] === value)
                .map((data) => ({ data: () => data })),
            }),
          };
        },
      };
    },
    runTransaction: async (
      run: (transaction: {
        get: (
          target: ReturnType<typeof ref>,
        ) => ReturnType<ReturnType<typeof ref>['get']>;
        set: (
          target: ReturnType<typeof ref>,
          data: Record<string, unknown>,
        ) => void;
        delete: (target: ReturnType<typeof ref>) => void;
      }) => Promise<unknown>,
    ) =>
      run({
        get: (target) => target.get(),
        set: (target, data) => void docs.set(target.id, data),
        delete: (target) => void docs.delete(target.id),
      }),
  };
  return { docs, firestore: firestore as unknown as Firestore };
}

const stores: [string, () => { store: HandoffStore; ids: () => string[] }][] = [
  [
    'memory',
    () => {
      const store = new MemoryHandoffStore();
      return { store, ids: () => [...store.documents.keys()] };
    },
  ],
  [
    'Firestore',
    () => {
      const { docs, firestore } = fakeFirestore();
      return {
        store: new FirestoreHandoffStore(() => firestore),
        ids: () => [...docs.keys()].map(decodeURIComponent),
      };
    },
  ],
];

describe.each(stores)('%s handoff store', (_name, make) => {
  it('keeps one record per anchor, whatever the repository’s case', async () => {
    const { store, ids } = make();
    const first = record();
    expect(await store.put(first, undefined)).toBe(true);
    const newer = record({
      anchor: { kind: 'github', repo: 'acme/widget', issue: 12 },
      to: 'session',
      at: '2026-12-25T13:00:00.000Z',
    });
    expect(await store.put(newer, first)).toBe(true);
    expect(ids()).toEqual(['github:acme/widget#12']);
    expect(
      await store.get({ kind: 'github', repo: 'ACME/WIDGET', issue: 12 }),
    ).toEqual(newer);
    expect(
      await store.get({ kind: 'github', repo: 'acme/widget', issue: 13 }),
    ).toBeUndefined();
  });

  it('writes only over the record the writer read', async () => {
    const { store } = make();
    const anchor = { kind: 'work' as const, id: WORK };
    const first = record({ anchor });
    const mine = record({ anchor, sessionId: 'cli-2', to: 'session' });
    const theirs = record({ anchor, sessionId: 'cli-3', to: 'session' });
    // Two writers that both read "no record": one wins.
    expect(await store.put(first, undefined)).toBe(true);
    expect(await store.put(mine, undefined)).toBe(false);
    expect(await store.get(anchor)).toEqual(first);
    // Two writers that both read `first`.
    expect(await store.put(theirs, first)).toBe(true);
    expect(await store.put(mine, first)).toBe(false);
    expect(await store.get(anchor)).toEqual(theirs);
    // And a writer that read a record since removed.
    await store.remove(anchor);
    expect(await store.put(mine, theirs)).toBe(false);
    expect(await store.get(anchor)).toBeUndefined();
  });

  it('removes a record, says whether there was one, and leaves one it was not asked for', async () => {
    const { store } = make();
    const anchor = { kind: 'work' as const, id: WORK };
    const held = record({ anchor, sessionId: 'cli-2', to: 'session' });
    await store.put(held, undefined);
    const mine = (stored: HandoffRecord) => stored.sessionId === 'cli-1';
    expect(await store.remove(anchor, mine)).toEqual({
      released: false,
      heldBy: 'cli-2',
    });
    expect(await store.get(anchor)).toEqual(held);
    expect(await store.remove(anchor)).toEqual({ released: true });
    expect(await store.remove(anchor)).toEqual({ released: false });
    expect(await store.remove(anchor, mine)).toEqual({ released: false });
    expect(await store.get(anchor)).toBeUndefined();
  });

  it('lists every record of a session newest first, and only its own', async () => {
    const { store } = make();
    // More than a page shows: ownership reads them all.
    const count = SESSION_HANDOFFS_LISTED + 2;
    for (let issue = 1; issue <= count; issue += 1)
      await store.put(
        record({
          anchor: { kind: 'github', repo: 'acme/widget', issue },
          at: new Date(Date.UTC(2026, 11, 25, 12, issue)).toISOString(),
        }),
        undefined,
      );
    await store.put(
      record({ anchor: { kind: 'work', id: WORK }, sessionId: 'cli-2' }),
      undefined,
    );
    const listed = await store.forSession('cli-1');
    expect(listed).toHaveLength(count);
    expect(listed[0]?.anchor).toMatchObject({ issue: count });
    expect(listed.at(-1)?.anchor).toMatchObject({ issue: 1 });
    expect(listed.every(({ sessionId }) => sessionId === 'cli-1')).toBe(true);
    expect(await store.forSession('nobody')).toEqual([]);
  });
});

describe('Firestore handoff store', () => {
  it('never reads a document it cannot parse as no record, and can still clear it', async () => {
    const { docs, firestore } = fakeFirestore();
    const store = new FirestoreHandoffStore(() => firestore);
    const anchor = { kind: 'github' as const, repo: 'acme/widget', issue: 12 };
    docs.set(encodeURIComponent('github:acme/widget#12'), {
      sessionId: 'cli-1',
      record: { ...record(), to: 'someone' },
    });
    await expect(store.get(anchor)).rejects.toThrow('unreadable');
    await expect(store.forSession('cli-1')).rejects.toThrow('unreadable');
    await expect(store.put(record(), undefined)).rejects.toThrow('unreadable');
    await expect(
      store.remove(anchor, ({ sessionId }) => sessionId === 'cli-1'),
    ).rejects.toThrow('unreadable');
    expect(docs.size).toBe(1);
    // Removing whatever is there repairs it.
    expect(await store.remove(anchor)).toEqual({ released: true });
    expect(await store.get(anchor)).toBeUndefined();
  });
});
