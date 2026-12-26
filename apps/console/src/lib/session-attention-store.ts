import 'server-only';

import { required } from '@agent-lcars/util-server';
import type { AcceptedSessionAttention } from '@agent-lcars/work';
import { Firestore } from '@google-cloud/firestore';

/**
 * Which workstation sessions are blocked on a dialog, as their own hosts
 * report it (docs/lifecycle-systems.md, "Session attention"). One document
 * per waiting session in the dispatch database's `sessionAttention`
 * collection, keyed by session id; a session that needs nobody has none.
 */
export const SESSION_ATTENTION = 'sessionAttention';

/** The Inbox lists this many at most, newest wait first. */
export const SESSION_ATTENTION_LIST_LIMIT = 50;

export interface StoredSessionAttention {
  sessionId: string;
  /** The host that reported it, from its verified identity. */
  host: string;
  /** The Inbox lists `blocked` only; `waiting` is an older host agent's
   * finished turn, kept to order its reports. */
  attention: Exclude<AcceptedSessionAttention, 'none'>;
  /** When the session entered the state, by the host's clock. */
  since: string;
  /** When its host last reported or confirmed it, by the Console's clock. */
  reportedAt: string;
  /** The herdr-core terminal its host last found the session in. */
  terminal?: string;
}

export interface SessionAttentionReport {
  sessionId: string;
  host: string;
  attention: AcceptedSessionAttention;
  occurredAt: string;
  terminal?: string;
  now: Date;
}

export interface SessionAttentionStore {
  /** Records or confirms a need, or clears it for `none`. False when the
   * report changes nothing it may: one that began later already stands, or
   * `none` names a wait another host reported. */
  report(input: SessionAttentionReport): Promise<boolean>;
  /** The most recently confirmed waits, up to
   * {@link SESSION_ATTENTION_LIST_LIMIT}. */
  list(): Promise<StoredSessionAttention[]>;
}

function isStored(value: unknown): value is StoredSessionAttention {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record['sessionId'] === 'string' &&
    typeof record['host'] === 'string' &&
    (record['attention'] === 'blocked' || record['attention'] === 'waiting') &&
    typeof record['since'] === 'string' &&
    Number.isFinite(Date.parse(record['since'])) &&
    typeof record['reportedAt'] === 'string' &&
    (record['terminal'] === undefined || typeof record['terminal'] === 'string')
  );
}

/** What a report leaves stored: the new or confirmed need, nothing for
 * `none`, or `'ignored'` when it may not change what stands: that began
 * after the report, or `none` names a wait another host reported. */
export function applySessionAttentionReport(
  current: StoredSessionAttention | undefined,
  input: SessionAttentionReport,
): StoredSessionAttention | undefined | 'ignored' {
  if (current && Date.parse(current.since) > Date.parse(input.occurredAt))
    return 'ignored';
  if (input.attention === 'none')
    return current && current.host !== input.host ? 'ignored' : undefined;
  return {
    sessionId: input.sessionId,
    host: input.host,
    attention: input.attention,
    since: input.occurredAt,
    reportedAt: input.now.toISOString(),
    // The latest report's terminal, or none: an older one may be wrong.
    ...(input.terminal !== undefined && { terminal: input.terminal }),
  };
}

export class FirestoreSessionAttentionStore implements SessionAttentionStore {
  constructor(private readonly firestore: () => Firestore) {}

  async report(input: SessionAttentionReport): Promise<boolean> {
    const db = this.firestore();
    const ref = db.collection(SESSION_ATTENTION).doc(input.sessionId);
    return db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      const data = snapshot.data();
      const current = isStored(data) ? data : undefined;
      const next = applySessionAttentionReport(current, input);
      if (next === 'ignored') return false;
      if (next === undefined) {
        if (snapshot.exists) transaction.delete(ref);
      } else transaction.set(ref, next);
      return true;
    });
  }

  async list(): Promise<StoredSessionAttention[]> {
    const snapshot = await this.firestore()
      .collection(SESSION_ATTENTION)
      .orderBy('reportedAt', 'desc')
      .limit(SESSION_ATTENTION_LIST_LIMIT)
      .get();
    return snapshot.docs.flatMap((doc) => {
      const data = doc.data();
      return isStored(data) ? [data] : [];
    });
  }
}

/** For tests and the hermetic console. */
export class MemorySessionAttentionStore implements SessionAttentionStore {
  readonly documents = new Map<string, StoredSessionAttention>();

  async report(input: SessionAttentionReport): Promise<boolean> {
    const next = applySessionAttentionReport(
      this.documents.get(input.sessionId),
      input,
    );
    if (next === 'ignored') return false;
    if (next === undefined) this.documents.delete(input.sessionId);
    else this.documents.set(input.sessionId, next);
    return true;
  }

  async list(): Promise<StoredSessionAttention[]> {
    return [...this.documents.values()]
      .sort((a, b) => b.reportedAt.localeCompare(a.reportedAt))
      .slice(0, SESSION_ATTENTION_LIST_LIMIT);
  }
}

let firestore: Firestore | undefined;
/** The production store. The Firestore client is opened on first use. */
export const sessionAttentionStore: SessionAttentionStore =
  new FirestoreSessionAttentionStore(
    () =>
      (firestore ??= new Firestore({
        projectId: required('PROJECT_ID'),
        databaseId: required('DISPATCH_FIRESTORE_DATABASE_ID'),
      })),
  );
