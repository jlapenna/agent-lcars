import 'server-only';

import { required } from '@agent-lcars/util-server';
import {
  type AgentEventSubscription,
  type AgentEventTarget,
  type CommentReceipt,
  isPendingSubscriptionExpired,
} from '@agent-lcars/work';
import { FieldValue, Firestore } from '@google-cloud/firestore';

import { OUTLINE_AGENT_DOCUMENTS } from './outline-event-store';

/**
 * Event subscriptions the router delivers to (#3538). One document per
 * subscription in the dispatch database's `agentEventSubscriptions`
 * collection. Ids are derived from the subscription's content, so a
 * repeated subscribe request finds the subscription it already made.
 */
export const AGENT_EVENT_SUBSCRIPTIONS = 'agentEventSubscriptions';

// One bounded document per authenticated host, outside subscription queries.
// Only explicit, committed unwatch operations can populate it.
const DELETE_RECEIPTS = 'agentEventDeleteReceipts';
const DELETE_REPLAY_MS = 60 * 60_000;
const DELETE_RECEIPT_LIMIT = 128;
type DeleteReceipts = Record<string, { createdAt: string; deletedAt: number }>;

function withDeletion(
  receipts: DeleteReceipts,
  id: string,
  createdAt: string,
  now: number,
): DeleteReceipts {
  const recent = Object.entries(receipts)
    .filter(
      ([key, receipt]) =>
        key !== id && receipt.deletedAt > now - DELETE_REPLAY_MS,
    )
    .sort(([, a], [, b]) => b.deletedAt - a.deletedAt)
    .slice(0, DELETE_RECEIPT_LIMIT - 1);
  return { [id]: { createdAt, deletedAt: now }, ...Object.fromEntries(recent) };
}

function replayDeletion(receipts: DeleteReceipts, id: string, now: number) {
  const receipt = receipts[id];
  return receipt && receipt.deletedAt > now - DELETE_REPLAY_MS
    ? receipt.createdAt
    : undefined;
}

/** How many recently routed event ids a subscription remembers, so a source
 * that sends the same event again does not deliver it twice. */
export const ROUTED_EVENT_MEMORY = 32;

export const COMMENT_RESERVATION_MS = 60_000;

interface StoredCommentReceipt {
  operation: string;
  pendingUntil: number;
  commentId?: string;
}

export class CommentReceiptConflict extends Error {}

function isReceiptWatch(
  s: StoredAgentEventSubscription,
  target: AgentEventTarget,
  key: string,
) {
  return (
    s.excludeSelf &&
    s.key === key &&
    (!s.kinds || s.kinds.includes('comment')) &&
    (target.type === 'work'
      ? s.target.type === 'work' && s.target.workId === target.workId
      : s.target.type === 'session' &&
        s.target.sessionId === target.sessionId &&
        s.target.host === target.host)
  );
}

/** Preserve active writes under contention. Bounded confirmed history fails
 * open on a very late redelivery. Never extend a reservation on replay. */
function updateCommentReceipts(
  current: readonly StoredCommentReceipt[],
  input: CommentReceipt,
  now: number,
): StoredCommentReceipt[] | undefined {
  const existing = current.find((r) => r.operation === input.operation);
  if (existing && !existing.commentId && existing.pendingUntil <= now)
    return undefined;
  if (input.commentId !== undefined) {
    if (!existing) return undefined; // e.g. a watch added since the reservation
    if (existing.commentId && existing.commentId !== input.commentId)
      throw new CommentReceiptConflict(
        'Operation already confirmed with another comment',
      );
    return current.map((r) =>
      r === existing ? { ...r, commentId: input.commentId } : r,
    );
  }
  if (existing) return [...current];
  const receipts = current.filter((r) => r.commentId || r.pendingUntil > now);
  if (receipts.length >= 64) {
    const oldest = receipts.findIndex((r) => r.commentId);
    if (oldest < 0)
      throw new CommentReceiptConflict('Too many active comment writes');
    receipts.splice(oldest, 1);
  }
  return [
    ...receipts,
    { operation: input.operation, pendingUntil: now + COMMENT_RESERVATION_MS },
  ];
}

export interface Registration extends AgentEventSubscription {
  /** Absent on watches created before the host scoped its delivery receipts.
   * Keep those envelopes stable when a publish is retried after an upgrade. */
  readonly scopedDelivery?: true;
}

export interface StoredAgentEventSubscription extends Registration {
  /** The most recent event ids already published for this subscription. */
  readonly commentReceipts?: readonly StoredCommentReceipt[];
  readonly routedEventIds?: readonly string[];
}

export interface AgentEventSubscriptionStore {
  recordComment(
    target: AgentEventTarget,
    input: CommentReceipt,
    now: number,
  ): Promise<boolean>;
  /** Creates the subscription, or returns the one already stored under its
   * id. */
  create(
    subscription: Registration,
  ): Promise<{ subscription: StoredAgentEventSubscription; created: boolean }>;
  get(id: string): Promise<StoredAgentEventSubscription | undefined>;
  /** Session subscriptions addressed to one host, optionally one session. */
  listForHost(
    host: string,
    sessionId?: string,
  ): Promise<StoredAgentEventSubscription[]>;
  countForSession(sessionId: string): Promise<number>;
  /** Subscriptions a dispatched run made on behalf of one native Work. */
  listForWork(workId: string): Promise<StoredAgentEventSubscription[]>;
  listForKey(key: string): Promise<StoredAgentEventSubscription[]>;
  /** A source prefix, used to find subscribed PRs affected by a base push. */
  listForKeyPrefix(prefix: string): Promise<StoredAgentEventSubscription[]>;
  /** Whether the document's last subscription ended undeliverable. */
  outlineFallbackEligible(documentId: string): Promise<boolean>;
  /** Activates every unexpired pending Outline subscription for `documentId`
   * once pike confirms `agentCreated === true`. */
  activatePendingOutline(documentId: string, nowMs?: number): Promise<number>;
  /** Revokes every pending Outline subscription for `documentId` when pike
   * confirms `agentCreated === false`. */
  revokePendingOutline(documentId: string): Promise<number>;
  /** Whether a document was removed. With `createdAt`, only the
   * subscription made at that time is removed: ids are deterministic, so one
   * removed and made again since the caller read it is left alone. */
  delete(
    id: string,
    createdAt?: string,
    explicitDeleteAt?: number,
  ): Promise<boolean>;
  /** Replay a lost success response only to the host that removed the watch. */
  deletedRegistration(
    host: string,
    id: string,
    now: number,
  ): Promise<string | undefined>;
  /** Records that `eventId` was published for the subscription, or removes
   * the subscription when that event ended it. A subscription removed in
   * the meantime stays removed. A replacement with the same id keeps its
   * own delivery history and lifetime. */
  settleRouted(
    subscription: Pick<AgentEventSubscription, 'id' | 'createdAt'>,
    eventId: string,
    ended: boolean,
    undeliverable?: boolean,
  ): Promise<void>;
}

function outlineDocumentId(subscription: AgentEventSubscription) {
  return subscription.source === 'outline:doc'
    ? subscription.key.slice('outline:doc:'.length)
    : undefined;
}

function remember(
  current: readonly string[] | undefined,
  eventId: string,
): string[] {
  const ids = (current ?? []).filter((id) => id !== eventId);
  ids.push(eventId);
  return ids.slice(-ROUTED_EVENT_MEMORY);
}

/** Writes only defined fields: the repository never stores `undefined`. */
function toDocument(subscription: Registration): StoredAgentEventSubscription {
  return {
    id: subscription.id,
    key: subscription.key,
    source: subscription.source,
    ...(subscription.kinds === undefined
      ? {}
      : { kinds: [...subscription.kinds] }),
    ...(subscription.until === undefined ? {} : { until: subscription.until }),
    ...(subscription.excludeSelf && { excludeSelf: true }),
    ...(subscription.deliver && { deliver: subscription.deliver }),
    ...(subscription.excludeActors === undefined
      ? {}
      : { excludeActors: [...subscription.excludeActors] }),
    ...(subscription.status === undefined
      ? {}
      : { status: subscription.status }),
    ...(subscription.pendingExpiresAt === undefined
      ? {}
      : { pendingExpiresAt: subscription.pendingExpiresAt }),
    ...(subscription.scopedDelivery && { scopedDelivery: true }),
    target: { ...subscription.target },
    createdAt: subscription.createdAt,
  };
}

/** gRPC ALREADY_EXISTS: what creating a document that exists fails with. */
function isAlreadyExists(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 6
  );
}

export class FirestoreAgentEventSubscriptionStore implements AgentEventSubscriptionStore {
  constructor(private readonly firestore: () => Firestore) {}

  private collection() {
    return this.firestore().collection(AGENT_EVENT_SUBSCRIPTIONS);
  }

  private receipts(host: string) {
    return this.firestore().collection(DELETE_RECEIPTS).doc(host);
  }

  async deletedRegistration(host: string, id: string, now: number) {
    const snapshot = await this.receipts(host).get();
    return replayDeletion(snapshot.data() ?? {}, id, now);
  }

  async recordComment(
    target: AgentEventTarget,
    input: CommentReceipt,
    now: number,
  ) {
    const query =
      target.type === 'work'
        ? this.collection().where('target.workId', '==', target.workId)
        : this.collection().where('target.sessionId', '==', target.sessionId);
    return this.firestore().runTransaction(async (tx) => {
      const result = await tx.get(query);
      let recorded = false;
      for (const doc of result.docs) {
        const s = doc.data() as StoredAgentEventSubscription;
        if (!isReceiptWatch(s, target, input.key)) continue;
        const receipts = updateCommentReceipts(
          s.commentReceipts ?? [],
          input,
          now,
        );
        if (receipts) {
          tx.update(doc.ref, { commentReceipts: receipts });
          recorded = true;
        }
      }
      return recorded;
    });
  }

  async create(subscription: Registration) {
    const ref = this.collection().doc(subscription.id);
    try {
      const batch = this.firestore().batch();
      batch.create(ref, toDocument(subscription));
      if (subscription.target.type === 'session')
        batch.set(
          this.receipts(subscription.target.host),
          { [subscription.id]: FieldValue.delete() },
          { merge: true },
        );
      // A new registration supersedes fallback from a prior registration.
      const documentId = outlineDocumentId(subscription);
      if (documentId !== undefined)
        batch.set(
          this.outlineDocument(documentId),
          { fallbackEligible: false },
          { merge: true },
        );
      await batch.commit();
      return { subscription, created: true };
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
      const existing = await this.get(subscription.id);
      if (existing === undefined) throw error;
      return { subscription: existing, created: false };
    }
  }

  async get(id: string) {
    const snapshot = await this.collection().doc(id).get();
    return snapshot.exists
      ? (snapshot.data() as StoredAgentEventSubscription)
      : undefined;
  }

  async listForHost(host: string, sessionId?: string) {
    // Equality filters only, so Firestore's single-field indexes serve the
    // query without a composite index.
    let query = this.collection().where('target.host', '==', host);
    if (sessionId !== undefined)
      query = query.where('target.sessionId', '==', sessionId);
    const result = await query.get();
    return result.docs.map((doc) => doc.data() as StoredAgentEventSubscription);
  }

  async countForSession(sessionId: string) {
    const result = await this.collection()
      .where('target.sessionId', '==', sessionId)
      .count()
      .get();
    return result.data().count;
  }

  async listForWork(workId: string) {
    const result = await this.collection()
      .where('target.workId', '==', workId)
      .get();
    return result.docs.map((doc) => doc.data() as StoredAgentEventSubscription);
  }

  async listForKey(key: string) {
    const result = await this.collection().where('key', '==', key).get();
    return result.docs.map((doc) => doc.data() as StoredAgentEventSubscription);
  }

  async listForKeyPrefix(prefix: string) {
    const result = await this.collection()
      .where('key', '>=', prefix)
      .where('key', '<', `${prefix}\uf8ff`)
      .get();
    return result.docs.map((doc) => doc.data() as StoredAgentEventSubscription);
  }

  private outlineDocument(documentId: string) {
    return this.firestore().collection(OUTLINE_AGENT_DOCUMENTS).doc(documentId);
  }

  async outlineFallbackEligible(documentId: string) {
    const snapshot = await this.outlineDocument(documentId).get();
    return snapshot.get('fallbackEligible') === true;
  }

  async activatePendingOutline(documentId: string, nowMs = Date.now()) {
    const key = `outline:doc:${documentId}`;
    const snap = await this.collection().where('key', '==', key).get();
    let activated = 0;
    const batch = this.firestore().batch();
    for (const doc of snap.docs) {
      const s = doc.data() as StoredAgentEventSubscription;
      if (s.status !== 'pending') continue;
      if (isPendingSubscriptionExpired(s, nowMs)) {
        batch.delete(doc.ref);
        continue;
      }
      batch.update(doc.ref, {
        status: 'active',
        pendingExpiresAt: FieldValue.delete(),
      });
      activated += 1;
    }
    if (snap.docs.length > 0) await batch.commit();
    return activated;
  }

  async revokePendingOutline(documentId: string) {
    const key = `outline:doc:${documentId}`;
    const snap = await this.collection().where('key', '==', key).get();
    let revoked = 0;
    const batch = this.firestore().batch();
    for (const doc of snap.docs) {
      const s = doc.data() as StoredAgentEventSubscription;
      if (s.status !== 'pending') continue;
      batch.delete(doc.ref);
      revoked += 1;
    }
    if (revoked > 0) await batch.commit();
    return revoked;
  }

  async delete(id: string, createdAt?: string, explicitDeleteAt?: number) {
    const ref = this.collection().doc(id);
    return this.firestore().runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) return false;
      if (createdAt !== undefined && snapshot.get('createdAt') !== createdAt)
        return false;
      const current = snapshot.data() as StoredAgentEventSubscription;
      if (
        explicitDeleteAt !== undefined &&
        current.scopedDelivery &&
        current.target.type === 'session'
      ) {
        const receipts = this.receipts(current.target.host);
        const prior = await transaction.get(receipts);
        transaction.set(
          receipts,
          withDeletion(
            prior.data() ?? {},
            id,
            current.createdAt,
            explicitDeleteAt,
          ),
        );
      }
      const documentId = outlineDocumentId(current);
      if (documentId !== undefined)
        transaction.set(
          this.outlineDocument(documentId),
          { fallbackEligible: false },
          { merge: true },
        );
      transaction.delete(ref);
      return true;
    });
  }

  async settleRouted(
    { id, createdAt }: Pick<AgentEventSubscription, 'id' | 'createdAt'>,
    eventId: string,
    ended: boolean,
    undeliverable = false,
  ) {
    const ref = this.collection().doc(id);
    await this.firestore().runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) return;
      const current = snapshot.data() as StoredAgentEventSubscription;
      if (current.createdAt !== createdAt) return;
      if (ended) {
        const documentId = outlineDocumentId(current);
        if (documentId !== undefined)
          transaction.set(
            this.outlineDocument(documentId),
            { fallbackEligible: undeliverable },
            { merge: true },
          );
        transaction.delete(ref);
        return;
      }
      transaction.update(ref, {
        routedEventIds: remember(current.routedEventIds, eventId),
      });
    });
  }
}

/** The same contract in memory, for tests and the hermetic console. */
export class MemoryAgentEventSubscriptionStore implements AgentEventSubscriptionStore {
  readonly documents = new Map<string, StoredAgentEventSubscription>();
  private readonly outlineFallback = new Map<string, boolean>();
  private readonly receipts = new Map<string, DeleteReceipts>();

  async deletedRegistration(host: string, id: string, now: number) {
    return replayDeletion(this.receipts.get(host) ?? {}, id, now);
  }

  async recordComment(
    target: AgentEventTarget,
    input: CommentReceipt,
    now: number,
  ) {
    const updates: StoredAgentEventSubscription[] = [];
    for (const s of this.documents.values()) {
      if (!isReceiptWatch(s, target, input.key)) continue;
      const commentReceipts = updateCommentReceipts(
        s.commentReceipts ?? [],
        input,
        now,
      );
      if (commentReceipts) updates.push({ ...s, commentReceipts });
    }
    for (const s of updates) this.documents.set(s.id, s);
    return updates.length > 0;
  }

  async create(subscription: Registration) {
    const existing = this.documents.get(subscription.id);
    if (existing !== undefined)
      return { subscription: structuredClone(existing), created: false };
    if (subscription.target.type === 'session') {
      const receipts = this.receipts.get(subscription.target.host);
      if (receipts) delete receipts[subscription.id];
    }
    this.documents.set(
      subscription.id,
      structuredClone(toDocument(subscription)),
    );
    const documentId = outlineDocumentId(subscription);
    if (documentId !== undefined) this.outlineFallback.set(documentId, false);
    return { subscription, created: true };
  }

  async get(id: string) {
    const found = this.documents.get(id);
    return found === undefined ? undefined : structuredClone(found);
  }

  async listForHost(host: string, sessionId?: string) {
    return [...this.documents.values()]
      .filter(
        ({ target }) =>
          target.type === 'session' &&
          target.host === host &&
          (sessionId === undefined || target.sessionId === sessionId),
      )
      .map((doc) => structuredClone(doc));
  }

  async countForSession(sessionId: string) {
    return [...this.documents.values()].filter(
      ({ target }) =>
        target.type === 'session' && target.sessionId === sessionId,
    ).length;
  }

  async listForWork(workId: string) {
    return [...this.documents.values()]
      .filter(
        ({ target }) => target.type === 'work' && target.workId === workId,
      )
      .map((doc) => structuredClone(doc));
  }

  async listForKey(key: string) {
    return [...this.documents.values()]
      .filter((doc) => doc.key === key)
      .map((doc) => structuredClone(doc));
  }

  async listForKeyPrefix(prefix: string) {
    return [...this.documents.values()]
      .filter((doc) => doc.key.startsWith(prefix))
      .map((doc) => structuredClone(doc));
  }

  async outlineFallbackEligible(documentId: string) {
    return this.outlineFallback.get(documentId) ?? false;
  }

  async activatePendingOutline(documentId: string, nowMs = Date.now()) {
    const key = `outline:doc:${documentId}`;
    let activated = 0;
    for (const [id, s] of this.documents.entries()) {
      if (s.key !== key || s.status !== 'pending') continue;
      if (isPendingSubscriptionExpired(s, nowMs)) {
        this.documents.delete(id);
        continue;
      }
      const { pendingExpiresAt: _exp, ...rest } = s;
      this.documents.set(id, { ...rest, status: 'active' });
      activated += 1;
    }
    return activated;
  }

  async revokePendingOutline(documentId: string) {
    const key = `outline:doc:${documentId}`;
    let revoked = 0;
    for (const [id, s] of this.documents.entries()) {
      if (s.key !== key || s.status !== 'pending') continue;
      this.documents.delete(id);
      revoked += 1;
    }
    return revoked;
  }

  async delete(id: string, createdAt?: string, explicitDeleteAt?: number) {
    const current = this.documents.get(id);
    if (!current) return false;
    if (createdAt !== undefined && current.createdAt !== createdAt)
      return false;
    if (
      explicitDeleteAt !== undefined &&
      current.scopedDelivery &&
      current.target.type === 'session'
    ) {
      const host = current.target.host;
      this.receipts.set(
        host,
        withDeletion(
          this.receipts.get(host) ?? {},
          id,
          current.createdAt,
          explicitDeleteAt,
        ),
      );
    }
    const documentId = outlineDocumentId(current);
    if (documentId !== undefined) this.outlineFallback.set(documentId, false);
    return this.documents.delete(id);
  }

  async settleRouted(
    { id, createdAt }: Pick<AgentEventSubscription, 'id' | 'createdAt'>,
    eventId: string,
    ended: boolean,
    undeliverable = false,
  ) {
    const current = this.documents.get(id);
    if (current?.createdAt !== createdAt) return;
    if (ended) {
      const documentId = outlineDocumentId(current);
      if (documentId !== undefined)
        this.outlineFallback.set(documentId, undeliverable);
      this.documents.delete(id);
      return;
    }
    this.documents.set(id, {
      ...current,
      routedEventIds: remember(current.routedEventIds, eventId),
    });
  }
}

let firestore: Firestore | undefined;
/** The production store. The Firestore client is opened on first use, so a
 * request refused before it reads anything needs no database
 * configuration. */
export const agentEventSubscriptionStore: AgentEventSubscriptionStore =
  new FirestoreAgentEventSubscriptionStore(
    () =>
      (firestore ??= new Firestore({
        projectId: required('PROJECT_ID'),
        databaseId: required('DISPATCH_FIRESTORE_DATABASE_ID'),
      })),
  );
