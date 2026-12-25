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

/** `unsent`: the topic rejected it outright; nothing left the Console. */
export type StoredSessionMessageOutcome = SessionMessageOutcome | 'unsent';

export interface StoredSessionMessage extends SessionMessage {
  outcome?: StoredSessionMessageOutcome;
  /** A short machine word that explains the outcome. */
  reason?: string;
  /** When the outcome was recorded, by the Console's clock. */
  settledAt?: string;
  /** Publications the Console started for it; absent means one. Counted in
   * the write that stores the message or finds it stored. */
  attempts?: number;
  /** How many of them the topic rejected outright. */
  rejected?: number;
  /** The topic accepted one of them. */
  published?: true;
  /** One of them failed where the Console cannot tell whether it left, and
   * none was accepted. It stays pending: its host may hold it. */
  publishUncertain?: true;
}

/** What became of one publication of a message. */
export type SessionMessagePublication = 'accepted' | 'rejected' | 'uncertain';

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
  'created' | 'retry' | 'duplicate' | 'conflict' | 'pending';

export interface SessionMessageStore {
  /** Adds a message, or counts one more publication of a stored one; see
   * {@link addSessionMessage}. After `created` and `retry` the caller
   * publishes and reports the result to {@link recordPublication}. */
  create(message: SessionMessage, now: Date): Promise<SessionMessageCreated>;
  /** Records what became of one publication. True when that leaves the
   * message `unsent`: every publication started for it was rejected. */
  recordPublication(
    sessionId: string,
    messageId: string,
    result: SessionMessagePublication,
    now: Date,
  ): Promise<boolean>;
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
        OUTCOMES.has(record['outcome']))) &&
    ['published', 'publishUncertain'].every(
      (field) => record[field] === undefined || record[field] === true,
    ) &&
    ['attempts', 'rejected'].every(
      (field) =>
        record[field] === undefined ||
        (Number.isInteger(record[field]) && (record[field] as number) >= 0),
    )
  );
}

function storedMessages(data: unknown): StoredSessionMessage[] {
  const messages = (data as { messages?: unknown } | undefined)?.messages;
  return Array.isArray(messages) ? messages.filter(isStored) : [];
}

/**
 * The document after adding `message` (`created`) or after counting one
 * more publication of it (`retry`), or why neither happened:
 *
 * - `duplicate`: this message is stored and no longer wanted: it has an
 *   outcome or has expired. Nothing is to be published.
 * - `conflict`: its id is stored with other text. An id names one text.
 * - `pending`: an earlier message to the session still awaits its outcome.
 *
 * `retry` is the same message sent again while it has no outcome and has
 * not expired. Counting the publication here, in the write that finds the
 * message, is what lets a rejection of an earlier publication know it was
 * not the only one. A stored message every publication of which was
 * rejected (`unsent`) is no duplicate: the same message replaces it, to be
 * published under the same id, which its host types at most once.
 */
export function addSessionMessage(
  current: readonly StoredSessionMessage[],
  message: SessionMessage,
  now: Date,
):
  | { created: 'created' | 'retry'; messages: StoredSessionMessage[] }
  | Exclude<SessionMessageCreated, 'created' | 'retry'> {
  const stored = current.find((entry) => entry.messageId === message.messageId);
  if (stored && stored.text !== message.text) return 'conflict';
  if (stored && stored.outcome === undefined)
    // Its expiry, not the longer time its host has to answer: a host
    // refuses a message it receives after that.
    return now.getTime() < Date.parse(stored.expiresAt)
      ? {
          created: 'retry',
          messages: current.map((entry) =>
            entry === stored
              ? { ...entry, attempts: (entry.attempts ?? 1) + 1 }
              : entry,
          ),
        }
      : 'duplicate';
  if (stored && stored.outcome !== 'unsent') return 'duplicate';
  const others = current.filter((entry) => entry !== stored);
  if (others.some((entry) => sessionMessagePending(entry, now)))
    return 'pending';
  return {
    created: 'created',
    messages: [...others, message].slice(-SESSION_MESSAGES_KEPT),
  };
}

/**
 * The document after one publication of a message ended as `result`, or
 * undefined when that changes nothing. A message with an outcome is left
 * alone: its host answered, which says more than any publication.
 */
export function recordSessionMessagePublication(
  current: readonly StoredSessionMessage[],
  messageId: string,
  result: SessionMessagePublication,
  now: Date,
): StoredSessionMessage[] | undefined {
  const found = current.find((entry) => entry.messageId === messageId);
  if (!found || found.outcome !== undefined) return undefined;
  let next: StoredSessionMessage;
  if (result === 'accepted') {
    if (found.published && !found.publishUncertain) return undefined;
    const { publishUncertain: _, ...rest } = found;
    next = { ...rest, published: true };
  } else if (result === 'uncertain') {
    if (found.published || found.publishUncertain) return undefined;
    next = { ...found, publishUncertain: true };
  } else {
    const rejected = (found.rejected ?? 0) + 1;
    next = {
      ...found,
      rejected,
      // Every publication started for it is known not to have left. An
      // accepted or uncertain one, or one still under way, is not among
      // the rejected, so the count falls short.
      ...(rejected >= (found.attempts ?? 1) && {
        outcome: 'unsent' as const,
        settledAt: now.toISOString(),
      }),
    };
  }
  return current.map((entry) => (entry === found ? next : entry));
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

/** Whether a write just left `messageId` unsent. */
function unsent(
  written: readonly StoredSessionMessage[] | undefined,
  messageId: string,
): boolean {
  return (
    written?.find((entry) => entry.messageId === messageId)?.outcome ===
    'unsent'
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
      transaction.set(ref, {
        sessionId: message.sessionId,
        messages: next.messages,
      });
      return next.created;
    });
  }

  async recordPublication(
    sessionId: string,
    messageId: string,
    result: SessionMessagePublication,
    now: Date,
  ): Promise<boolean> {
    const db = this.firestore();
    const ref = db.collection(SESSION_MESSAGES).doc(sessionId);
    return db.runTransaction(async (transaction) => {
      const next = recordSessionMessagePublication(
        storedMessages((await transaction.get(ref)).data()),
        messageId,
        result,
        now,
      );
      if (next) transaction.set(ref, { sessionId, messages: next });
      return unsent(next, messageId);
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
    this.documents.set(message.sessionId, next.messages);
    return next.created;
  }

  async recordPublication(
    sessionId: string,
    messageId: string,
    result: SessionMessagePublication,
    now: Date,
  ): Promise<boolean> {
    const next = recordSessionMessagePublication(
      this.documents.get(sessionId) ?? [],
      messageId,
      result,
      now,
    );
    if (next) this.documents.set(sessionId, next);
    return unsent(next, messageId);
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
