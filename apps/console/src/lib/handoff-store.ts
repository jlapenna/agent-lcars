import 'server-only';

import { required } from '@agent-lcars/util-server';
import {
  type HandoffAnchor,
  handoffAnchorKey,
  type HandoffRecord,
  handoffRecordSchema,
  sameHandoffRecord,
} from '@agent-lcars/work';
import { Firestore } from '@google-cloud/firestore';

/** One document per anchor (docs/lifecycle-systems.md, "Local and fleet
 * handoff"). The newest record replaces the one before it. */
export const WORK_HANDOFFS = 'workHandoffs';

/** A session's page lists at most this many. */
export const SESSION_HANDOFFS_LISTED = 20;

/** Why a record was not removed: there was none, or it was not the one
 * asked for (`heldBy` names the session whose record it is). */
export type HandoffRemoval =
  { released: true } | { released: false; heldBy?: string };

export interface HandoffStore {
  /** The anchor's record. Throws when a stored document cannot be read as
   * one: an unreadable record is never the same as no record. */
  get(anchor: HandoffAnchor): Promise<HandoffRecord | undefined>;
  /** Writes `record` while the anchor's record is still `expected`
   * (undefined: none). False when it changed in between, and nothing is
   * written. */
  put(
    record: HandoffRecord,
    expected: HandoffRecord | undefined,
  ): Promise<boolean>;
  /** Removes the anchor's record. With `only`, removes it when that says
   * so and otherwise leaves it. Without `only` it removes whatever is
   * stored, readable or not. */
  remove(
    anchor: HandoffAnchor,
    only?: (record: HandoffRecord) => boolean,
  ): Promise<HandoffRemoval>;
  /** Every record of a session, newest first: one per anchor it handed off
   * or took over. Throws when one of them cannot be read. */
  forSession(sessionId: string): Promise<HandoffRecord[]>;
}

/** The stored document: the record, and the field its query matches on. */
function stored(record: HandoffRecord) {
  return { record, sessionId: record.sessionId };
}

function parsed(data: unknown): HandoffRecord {
  const record = handoffRecordSchema.safeParse(
    (data as { record?: unknown } | undefined)?.record,
  );
  if (!record.success) throw new Error('a stored handoff record is unreadable');
  return record.data;
}

const newestFirst = (a: HandoffRecord, b: HandoffRecord) =>
  b.at.localeCompare(a.at);

const documentId = (anchor: HandoffAnchor) =>
  encodeURIComponent(handoffAnchorKey(anchor));

function removal(
  record: HandoffRecord | undefined,
  only: ((record: HandoffRecord) => boolean) | undefined,
): HandoffRemoval {
  if (record === undefined) return { released: false };
  return only === undefined || only(record)
    ? { released: true }
    : { released: false, heldBy: record.sessionId };
}

export class FirestoreHandoffStore implements HandoffStore {
  constructor(private readonly firestore: () => Firestore) {}

  private collection() {
    return this.firestore().collection(WORK_HANDOFFS);
  }

  async get(anchor: HandoffAnchor): Promise<HandoffRecord | undefined> {
    const snapshot = await this.collection().doc(documentId(anchor)).get();
    return snapshot.exists ? parsed(snapshot.data()) : undefined;
  }

  async put(
    record: HandoffRecord,
    expected: HandoffRecord | undefined,
  ): Promise<boolean> {
    const ref = this.collection().doc(documentId(record.anchor));
    return this.firestore().runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      const current = snapshot.exists ? parsed(snapshot.data()) : undefined;
      if (!sameHandoffRecord(current, expected)) return false;
      transaction.set(ref, stored(record));
      return true;
    });
  }

  async remove(
    anchor: HandoffAnchor,
    only?: (record: HandoffRecord) => boolean,
  ): Promise<HandoffRemoval> {
    const ref = this.collection().doc(documentId(anchor));
    return this.firestore().runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) return { released: false };
      // Removing whatever is there is how an unreadable record is repaired.
      const result =
        only === undefined
          ? { released: true as const }
          : removal(parsed(snapshot.data()), only);
      if (result.released) transaction.delete(ref);
      return result;
    });
  }

  async forSession(sessionId: string): Promise<HandoffRecord[]> {
    // One equality, so no composite index; sorted here. Not capped: a
    // record that releases a pull request must never fall off the end.
    const snapshot = await this.collection()
      .where('sessionId', '==', sessionId)
      .get();
    return snapshot.docs.map((doc) => parsed(doc.data())).sort(newestFirst);
  }
}

/** For tests and the hermetic console. */
export class MemoryHandoffStore implements HandoffStore {
  readonly documents = new Map<string, HandoffRecord>();

  async get(anchor: HandoffAnchor): Promise<HandoffRecord | undefined> {
    return this.documents.get(handoffAnchorKey(anchor));
  }

  async put(
    record: HandoffRecord,
    expected: HandoffRecord | undefined,
  ): Promise<boolean> {
    const key = handoffAnchorKey(record.anchor);
    if (!sameHandoffRecord(this.documents.get(key), expected)) return false;
    this.documents.set(key, record);
    return true;
  }

  async remove(
    anchor: HandoffAnchor,
    only?: (record: HandoffRecord) => boolean,
  ): Promise<HandoffRemoval> {
    const key = handoffAnchorKey(anchor);
    const result = removal(this.documents.get(key), only);
    if (result.released) this.documents.delete(key);
    return result;
  }

  async forSession(sessionId: string): Promise<HandoffRecord[]> {
    return [...this.documents.values()]
      .filter((record) => record.sessionId === sessionId)
      .sort(newestFirst);
  }
}

let firestore: Firestore | undefined;
/** The production store, in the dispatch database. The Firestore client is
 * opened on first use. */
export const handoffStore: HandoffStore = new FirestoreHandoffStore(
  () =>
    (firestore ??= new Firestore({
      projectId: required('PROJECT_ID'),
      databaseId: required('DISPATCH_FIRESTORE_DATABASE_ID'),
    })),
);
