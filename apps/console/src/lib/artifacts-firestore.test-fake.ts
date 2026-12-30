import type { Firestore } from '@google-cloud/firestore';

import {
  ARTIFACT_MERGE_COLLECTION,
  ARTIFACT_MERGE_DOC,
} from './artifacts-merge-runner';
import { ARTIFACTS_COLLECTION } from './artifacts-store';

type Data = Record<string, unknown>;

/** The few Firestore calls the merge makes. */
export function fakeFirestore() {
  const collections = new Map<string, Map<string, Data>>();
  const docsOf = (name: string) => {
    const docs = collections.get(name) ?? new Map<string, Data>();
    collections.set(name, docs);
    return docs;
  };
  const failing = new Set<string>();
  const snapshot = (entries: [string, Data][]) => ({
    docs: entries.map(([id, data]) => ({ id, data: () => data })),
  });
  const collection = (name: string) => {
    const docs = docsOf(name);
    const query = (after: string, limit: number) => ({
      startAfter: (cursor: string) => query(cursor, limit),
      limit: (next: number) => query(after, next),
      get: async () =>
        snapshot(
          [...docs]
            .filter(([id]) => id > after)
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .slice(0, limit),
        ),
    });
    return {
      doc: (id: string) => ({
        id,
        get: async () => ({
          exists: docs.has(id),
          data: () => docs.get(id),
        }),
        set: async (data: Data) => void docs.set(id, data),
        write: (data: Data) => void docs.set(id, data),
        remove: () => void docs.delete(id),
      }),
      orderBy: () => query('', Infinity),
      get: async () => snapshot([...docs]),
      where: (field: string, op: string, value: string) =>
        filtered([[field, op, value]]),
    };
    function filtered(filters: [string, string, string][]): {
      where: (field: string, op: string, value: string) => unknown;
      get: () => Promise<unknown>;
      count: () => unknown;
    } {
      const matches = (data: Data, [field, op, value]: string[]) => {
        if (op === 'array-contains') {
          return (data[field] as string[] | undefined)?.includes(value);
        }
        const found = field
          .split('.')
          .reduce<unknown>(
            (node, part) => (node as Data | undefined)?.[part],
            data,
          );
        if (op === '>=') return typeof found === 'string' && found >= value;
        if (op === '<') return typeof found === 'string' && found < value;
        return found === value;
      };
      const matching = () =>
        [...docs].filter(([, data]) =>
          filters.every((filter) => matches(data, filter)),
        );
      return {
        where: (field: string, op: string, value: string) =>
          filtered([...filters, [field, op, value]]),
        get: async () => {
          if (filters.some(([, , value]) => failing.has(value))) {
            throw new Error('unavailable');
          }
          return {
            docs: matching().map(([id, data]) => ({
              id,
              data: () => data,
              ref: {
                merge: (next: Data) => void docs.set(id, { ...data, ...next }),
              },
            })),
          };
        },
        count: () => ({
          get: async () => ({
            data: () => ({ count: matching().length }),
          }),
        }),
      };
    }
  };
  type Ref = { write: (data: Data) => void; remove: () => void };
  const firestore = {
    collection,
    runTransaction: async (
      run: (tx: {
        get: (query: { get: () => unknown }) => unknown;
        set: (ref: Ref, data: Data) => void;
        delete: (ref: Ref) => void;
        update: (ref: { merge: (data: Data) => void }, data: Data) => void;
      }) => unknown,
    ) =>
      run({
        get: (query) => query.get(),
        set: (ref, data) => ref.write(data),
        delete: (ref) => ref.remove(),
        update: (ref, data) => ref.merge(data),
      }),
  };
  return {
    firestore: firestore as unknown as Firestore,
    artifacts: docsOf(ARTIFACTS_COLLECTION),
    state: () => docsOf(ARTIFACT_MERGE_COLLECTION).get(ARTIFACT_MERGE_DOC),
    failing,
  };
}
