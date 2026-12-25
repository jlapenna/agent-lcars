import 'server-only';

import { required } from '@agent-lcars/util-server';
import {
  SESSION_MESSAGE_ANSWER_GRACE_MS,
  SESSION_MESSAGE_OUTCOMES,
  type SessionMessage,
  type SessionMessageOutcome,
} from '@agent-lcars/work';
import { Firestore } from '@google-cloud/firestore';

/**
 * Messages admins sent from the Console to workstation sessions
 * (docs/lifecycle-systems.md, "Operator messages to local sessions"). One
 * document per session in the dispatch database's `sessionMessages`
 * collection, keyed by session id, holding its most recent messages. It is
 * also the record of who sent what to which session.
 */
export const SESSION_MESSAGES = 'sessionMessages';

/** A session's document keeps this many messages, newest last. */
export const SESSION_MESSAGES_KEPT = 20;

/** `unsent`: the Console could not publish it; nothing left the Console. */
export type StoredSessionMessageOutcome = SessionMessageOutcome | 'unsent';

export interface StoredSessionMessage extends SessionMessage {
  outcome?: StoredSessionMessageOutcome;
  /** A short machine word that explains the outcome. */
  reason?: string;
  /** When the outcome was recorded, by the Console's clock. */
  settledAt?: string;
}

/** Whether a message may still be typed, or its host may still answer. */
export function sessionMessagePending(
  message: StoredSessionMessage,
  now: Date,
): boolean {
  return (
    message.outcome === undefined &&
    now.getTime() <
      Date.parse(message.expiresAt) + SESSION_MESSAGE_ANSWER_GRACE_MS
  );
}

export interface SessionMessageSettlement {
  sessionId: string;
  messageId: string;
  /** The reporting host, or undefined for the Console's own `unsent`. */
  host?: string;
  outcome: StoredSessionMessageOutcome;
  reason?: string;
  now: Date;
}

export type SessionMessageCreated =
  'created' | 'duplicate' | 'conflict' | 'pending';

export interface SessionMessageStore {
  /** Adds a message; see {@link addSessionMessage} for the refusals. */
  create(message: SessionMessage, now: Date): Promise<SessionMessageCreated>;
  /** Records a message's outcome. The first outcome stands. `missing` when
   * there is no such message for that host. */
  settle(
    input: SessionMessageSettlement,
  ): Promise<'recorded' | 'stands' | 'missing'>;
  /** A session's stored messages, newest first. */
  list(sessionId: string): Promise<StoredSessionMessage[]>;
  /** Forget a session's messages. Only the hermetic Console resets. */
  clear(sessionId: string): Promise<void>;
}

const OUTCOMES = new Set<string>([...SESSION_MESSAGE_OUTCOMES, 'unsent']);

function isStored(value: unknown): value is StoredSessionMessage {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    ['messageId', 'sessionId', 'host', 'author', 'text'].every(
      (field) => typeof record[field] === 'string',
    ) &&
    ['createdAt', 'expiresAt'].every(
      (field) =>
        typeof record[field] === 'string' &&
        Number.isFinite(Date.parse(record[field])),
    ) &&
    (record['outcome'] === undefined ||
      (typeof record['outcome'] === 'string' &&
        OUTCOMES.has(record['outcome'])))
  );
}

function storedMessages(data: unknown): StoredSessionMessage[] {
  const messages = (data as { messages?: unknown } | undefined)?.messages;
  return Array.isArray(messages) ? messages.filter(isStored) : [];
}

/**
 * The document after adding `message`, or why it was not added:
 *
 * - `duplicate`: this message is already stored and was published; nothing
 *   is to be done again.
 * - `conflict`: its id is stored with other text. An id names one text.
 * - `pending`: an earlier message to the session still awaits its outcome.
 *
 * A stored message the Console could not publish (`unsent`) is no
 * duplicate: the same message replaces it, to be published under the same
 * id, which its host types at most once.
 */
export function addSessionMessage(
  current: readonly StoredSessionMessage[],
  message: SessionMessage,
  now: Date,
): StoredSessionMessage[] | Exclude<SessionMessageCreated, 'created'> {
  const stored = current.find((entry) => entry.messageId === message.messageId);
  if (stored && stored.text !== message.text) return 'conflict';
  if (stored && stored.outcome !== 'unsent') return 'duplicate';
  const others = current.filter((entry) => entry !== stored);
  if (others.some((entry) => sessionMessagePending(entry, now)))
    return 'pending';
  return [...others, message].slice(-SESSION_MESSAGES_KEPT);
}

/** The document after settling one message, or why nothing changed. */
export function settleSessionMessage(
  current: readonly StoredSessionMessage[],
  input: SessionMessageSettlement,
): StoredSessionMessage[] | 'stands' | 'missing' {
  const found = current.find((entry) => entry.messageId === input.messageId);
  if (!found || (input.host !== undefined && found.host !== input.host))
    return 'missing';
  if (found.outcome !== undefined) return 'stands';
  return current.map((entry) =>
    entry === found
      ? {
          ...entry,
          outcome: input.outcome,
          ...(input.reason && { reason: input.reason }),
          settledAt: input.now.toISOString(),
        }
      : entry,
  );
}

export class FirestoreSessionMessageStore implements SessionMessageStore {
  constructor(private readonly firestore: () => Firestore) {}

  async create(
    message: SessionMessage,
    now: Date,
  ): Promise<SessionMessageCreated> {
    const db = this.firestore();
    const ref = db.collection(SESSION_MESSAGES).doc(message.sessionId);
    return db.runTransaction(async (transaction) => {
      const next = addSessionMessage(
        storedMessages((await transaction.get(ref)).data()),
        message,
        now,
      );
      if (typeof next === 'string') return next;
      transaction.set(ref, { sessionId: message.sessionId, messages: next });
      return 'created';
    });
  }

  async settle(
    input: SessionMessageSettlement,
  ): Promise<'recorded' | 'stands' | 'missing'> {
    const db = this.firestore();
    const ref = db.collection(SESSION_MESSAGES).doc(input.sessionId);
    return db.runTransaction(async (transaction) => {
      const next = settleSessionMessage(
        storedMessages((await transaction.get(ref)).data()),
        input,
      );
      if (typeof next === 'string') return next;
      transaction.set(ref, { sessionId: input.sessionId, messages: next });
      return 'recorded';
    });
  }

  async list(sessionId: string): Promise<StoredSessionMessage[]> {
    const snapshot = await this.firestore()
      .collection(SESSION_MESSAGES)
      .doc(sessionId)
      .get();
    return storedMessages(snapshot.data()).reverse();
  }

  async clear(sessionId: string): Promise<void> {
    await this.firestore().collection(SESSION_MESSAGES).doc(sessionId).delete();
  }
}

/** For tests and the hermetic console. */
export class MemorySessionMessageStore implements SessionMessageStore {
  readonly documents = new Map<string, StoredSessionMessage[]>();

  async create(
    message: SessionMessage,
    now: Date,
  ): Promise<SessionMessageCreated> {
    const next = addSessionMessage(
      this.documents.get(message.sessionId) ?? [],
      message,
      now,
    );
    if (typeof next === 'string') return next;
    this.documents.set(message.sessionId, next);
    return 'created';
  }

  async settle(
    input: SessionMessageSettlement,
  ): Promise<'recorded' | 'stands' | 'missing'> {
    const next = settleSessionMessage(
      this.documents.get(input.sessionId) ?? [],
      input,
    );
    if (typeof next === 'string') return next;
    this.documents.set(input.sessionId, next);
    return 'recorded';
  }

  async list(sessionId: string): Promise<StoredSessionMessage[]> {
    return [...(this.documents.get(sessionId) ?? [])].reverse();
  }

  async clear(sessionId: string): Promise<void> {
    this.documents.delete(sessionId);
  }
}

let firestore: Firestore | undefined;
/** The production store. The Firestore client is opened on first use. */
export const sessionMessageStore: SessionMessageStore =
  new FirestoreSessionMessageStore(
    () =>
      (firestore ??= new Firestore({
        projectId: required('PROJECT_ID'),
        databaseId: required('DISPATCH_FIRESTORE_DATABASE_ID'),
      })),
  );
