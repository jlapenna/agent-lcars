import 'server-only';

import { createHash } from 'node:crypto';

import { required } from '@agent-lcars/util-server';
import {
  Firestore,
  type QueryDocumentSnapshot,
  type Transaction,
} from '@google-cloud/firestore';

import { isControlPlaneRepository } from './deployment';
import {
  factorySchema,
  groupSchema,
  mergeEvent,
  type Outcome,
} from './factory';

let firestore: Firestore | undefined;
function database() {
  return (firestore ??= new Firestore({
    projectId: required('PROJECT_ID'),
    databaseId: required('DISPATCH_FIRESTORE_DATABASE_ID'),
  }));
}
const collection = 'orchestrator-factory';
const dailyReservationLimit = 1_000;
const digest = (...values: string[]) =>
  createHash('sha256').update(JSON.stringify(values)).digest('hex');
const key = (repo: string, number: number, head: string) =>
  digest(repo, String(number), head);
export const day = 86400000;

export async function registerMerge(payload: unknown) {
  const event = mergeEvent(payload);
  if (
    !event ||
    !isControlPlaneRepository(event.repo) ||
    Date.now() - Date.parse(event.at) > day
  )
    return;
  const ref = database()
    .collection(collection)
    .doc(key(event.repo, event.number, event.head));
  await database().runTransaction(async (tx) => {
    if (!(await tx.get(ref)).exists)
      tx.create(ref, {
        ...event,
        kind: 'delivery',
        state: 'queued',
        due: Date.now(),
      });
  });
}

export interface ScheduledFailure {
  id: string;
  at: string;
  name: string;
  profile: string;
  pipeline: string;
  summary: string;
  message: string;
}

// Called in the same transaction that clears the job's active pointer.
export async function recordFailure(
  db: Firestore,
  tx: Transaction,
  failure: ScheduledFailure,
) {
  const family = failure.name.replace(/-\d+$/u, '');
  const signature = digest(
    family,
    failure.pipeline,
    failure.profile,
    failure.summary,
    failure.message.trim().replace(/\s+/gu, ' '),
  );
  const ref = db
    .collection(collection)
    .doc(digest(failure.at.slice(0, 10), signature));
  const snapshot = await tx.get(ref);
  const group = snapshot.exists
    ? groupSchema.parse(snapshot.data())
    : groupSchema.parse({
        kind: 'group',
        at: failure.at,
        state: 'single',
        family,
        signature,
        summary: failure.summary.slice(0, 120),
        members: [],
        retries: [],
        succeeded: 0,
      });
  if (group.members.includes(failure.id) || group.members.length >= 100) return;
  group.members.push(failure.id);
  if (group.members.length === 2) {
    group.state = 'queued';
    group.due = Date.now() + 15 * 60000;
  } else if (group.state === 'recovered') {
    group.state = 'waiting';
    group.due = Date.now() + 15 * 60000;
  }
  tx.set(ref, group);
}

// One idempotent admission ledger across instances, including crash retries.
export async function reserve(key: string, now: number) {
  const ref = database()
    .collection('orchestrator-factory-budgets')
    .doc(new Date(now).toISOString().slice(0, 10));
  return database().runTransaction(async (tx) => {
    const keys = (await tx.get(ref)).get('keys') as string[] | undefined;
    if (keys?.includes(key)) return true;
    if ((keys?.length ?? 0) >= dailyReservationLimit) return false;
    tx.set(ref, { keys: [...(keys ?? []), key] });
    return true;
  });
}

export async function recentFactory(now: number) {
  const from = new Date(now - 14 * day).toISOString();
  const until = new Date(now).toISOString();
  const query = database()
    .collection(collection)
    .where('at', '>', from)
    .where('at', '<=', until)
    .orderBy('at', 'desc');
  const rows: Outcome[] = [];
  let cursor: QueryDocumentSnapshot | undefined;
  // The receipt list is bounded in the view, after both period metrics are
  // calculated. A page failure rejects the whole read, never a partial week.
  for (;;) {
    const page = await (cursor ? query.startAfter(cursor) : query)
      .limit(500)
      .get();
    rows.push(...page.docs.map((doc) => factorySchema.parse(doc.data())));
    if (page.size < 500) break;
    cursor = page.docs.at(-1);
  }
  return { rows, from, until };
}

export async function processDue(
  deadline: number,
  process: (item: Outcome) => Promise<void>,
  onError: (id: string, error: unknown) => void,
) {
  const docs = await database()
    .collection(collection)
    .where('due', '<=', Date.now())
    .orderBy('due')
    .limit(5)
    .get();
  for (const doc of docs.docs) {
    if (Date.now() >= deadline) break;
    // Compare-and-set protects concurrent ticks and membership changes. Side
    // effects all have stable identities, including after a lost write.
    try {
      const row = factorySchema.parse(doc.data());
      delete row.due;
      await process(row);
      const saved = factorySchema.parse(row);
      await database().runTransaction(async (tx) => {
        const latest = await tx.get(doc.ref);
        if (latest.updateTime?.isEqual(doc.updateTime)) tx.set(doc.ref, saved);
      });
    } catch (error) {
      onError(doc.id, error);
      await doc.ref
        .update(
          { due: Date.now() + 300000, state: 'unavailable' },
          { lastUpdateTime: doc.updateTime },
        )
        .catch(() => undefined);
    }
  }
}
