import 'server-only';

import { required } from '@agent-lcars/util-server';
import type { OutlineEventNotice } from '@agent-lcars/work';
import { Firestore } from '@google-cloud/firestore';

// Source and receipt metadata outlive the host subscription's seven-day
// retention, then Firestore TTL removes it. Creator observations are durable.
const expiresAt = () => new Date(Date.now() + 14 * 24 * 60 * 60_000);

export const OUTLINE_AGENT_DOCUMENTS = 'outlineAgentDocuments';

export interface OutlineDocumentObservation {
  readonly agentCreated: boolean;
  readonly creatorVerified?: boolean;
}
export interface OutlineDeliveryReceipt {
  readonly deliveryId: string;
  readonly suppressFallback?: boolean;
  readonly host: string;
  readonly notice: OutlineEventNotice;
}
export interface OutlineEventStore {
  saveNotice(notice: OutlineEventNotice): Promise<void>;
  notice(id: string): Promise<OutlineEventNotice | undefined>;
  /** When the notice was first received: records now on the first call and
   * returns that time on every later one. */
  receivedAt(noticeId: string): Promise<number>;
  wasRouted(noticeId: string): Promise<boolean>;
  markRouted(noticeId: string): Promise<void>;
  observe(documentId: string, agentCreated: boolean): Promise<void>;
  document(documentId: string): Promise<OutlineDocumentObservation | undefined>;
  saveReceipt(receipt: OutlineDeliveryReceipt): Promise<void>;
  receipt(deliveryId: string): Promise<OutlineDeliveryReceipt | undefined>;
  /** LCARS's own "session has ended" comments, which are not agent replies. */
  saveFallbackComment(commentId: string): Promise<void>;
  isFallbackComment(commentId: string): Promise<boolean>;
}

/** Only immutable identifiers, positive creator observations and host delivery
 * receipts. There is no second document-to-terminal registration map. */
export class FirestoreOutlineEventStore implements OutlineEventStore {
  constructor(private readonly firestore: () => Firestore) {}

  async saveNotice(notice: OutlineEventNotice) {
    await this.firestore()
      .collection('outlineAgentNotices')
      .doc(notice.deliveryId)
      .set({ ...notice, expiresAt: expiresAt() }, { merge: true });
  }
  async notice(id: string) {
    const result = await this.firestore()
      .collection('outlineAgentNotices')
      .doc(id)
      .get();
    if (!result.exists) return undefined;
    const {
      expiresAt: _expiry,
      routed: _routed,
      receivedAt: _receivedAt,
      ...notice
    } = result.data() ?? {};
    return notice as OutlineEventNotice;
  }
  async receivedAt(noticeId: string) {
    const ref = this.firestore()
      .collection('outlineAgentNotices')
      .doc(noticeId);
    return this.firestore().runTransaction(async (transaction) => {
      const existing = (await transaction.get(ref)).data()?.receivedAt;
      if (typeof existing === 'number') return existing;
      const now = Date.now();
      transaction.set(ref, { receivedAt: now }, { merge: true });
      return now;
    });
  }
  async wasRouted(noticeId: string) {
    const result = await this.firestore()
      .collection('outlineAgentNotices')
      .doc(noticeId)
      .get();
    return result.data()?.routed === true;
  }
  async markRouted(noticeId: string) {
    await this.firestore()
      .collection('outlineAgentNotices')
      .doc(noticeId)
      .set({ routed: true }, { merge: true });
  }
  async observe(documentId: string, agentCreated: boolean) {
    await this.firestore()
      .collection(OUTLINE_AGENT_DOCUMENTS)
      .doc(documentId)
      .set({ agentCreated, creatorVerified: true }, { merge: true });
  }
  async document(documentId: string) {
    const result = await this.firestore()
      .collection(OUTLINE_AGENT_DOCUMENTS)
      .doc(documentId)
      .get();
    return result.exists
      ? (result.data() as OutlineDocumentObservation)
      : undefined;
  }
  async saveFallbackComment(commentId: string) {
    // Shares the notices collection, and so its TTL policy.
    await this.firestore()
      .collection('outlineAgentNotices')
      .doc(`fallback-${commentId}`)
      .set({ expiresAt: expiresAt() });
  }
  async isFallbackComment(commentId: string) {
    const result = await this.firestore()
      .collection('outlineAgentNotices')
      .doc(`fallback-${commentId}`)
      .get();
    return result.exists;
  }
  async saveReceipt(receipt: OutlineDeliveryReceipt) {
    await this.firestore()
      .collection('outlineAgentReceipts')
      .doc(encodeURIComponent(receipt.deliveryId))
      .set({ ...receipt, expiresAt: expiresAt() });
  }
  async receipt(deliveryId: string) {
    const result = await this.firestore()
      .collection('outlineAgentReceipts')
      .doc(encodeURIComponent(deliveryId))
      .get();
    return result.exists
      ? (result.data() as OutlineDeliveryReceipt)
      : undefined;
  }
}

let firestore: Firestore | undefined;
export const outlineEventStore: OutlineEventStore =
  new FirestoreOutlineEventStore(() => {
    firestore ??= new Firestore({
      projectId: required('PROJECT_ID'),
      databaseId: required('DISPATCH_FIRESTORE_DATABASE_ID'),
    });
    return firestore;
  });
