import type {
  AgentEventSubscription,
  OutlineEventNotice,
  OutlineSourceJob,
} from '@agent-lcars/work';
import { hasNewFeedback, outlineFallbackCommentId } from '@agent-lcars/work';
import { describe, expect, it, vi } from 'vitest';

import { MemoryAgentEventSubscriptionStore } from './agent-event-store';
import { MemoryArtifactStore } from './artifacts-store';
import {
  acceptOutlineSourceReport,
  normalizedOutlineEvent,
  outlineFallbackId,
  queueOutlineEvent,
  queueOutlineFallback,
} from './outline-event-source';
import {
  FirestoreOutlineEventStore,
  type OutlineDeliveryReceipt,
  type OutlineDocumentObservation,
  type OutlineEventStore,
} from './outline-event-store';
import type { WorkResumeOutcome } from './work-event-resume';

const id = '00000000-0000-4000-8000-000000000001';
const doc = '00000000-0000-4000-8000-000000000002';
const notice: OutlineEventNotice = {
  deliveryId: id,
  documentId: doc,
  objectId: '00000000-0000-4000-8000-000000000003',
  actorId: '00000000-0000-4000-8000-000000000004',
  event: 'comments.create',
  occurredAt: '2026-11-26T01:00:00Z',
};
function fixture() {
  const notices = new Map<string, OutlineEventNotice>([[id, notice]]);
  const documents = new Map<string, OutlineDocumentObservation>();
  const receipts = new Map<string, OutlineDeliveryReceipt>();
  const routed = new Set<string>();
  const fallbackComments = new Set<string>();
  const received = new Map<string, number>();
  const store: OutlineEventStore = {
    saveNotice: async (n) => {
      notices.set(n.deliveryId, n);
    },
    notice: async (id) => notices.get(id),
    receivedAt: async (id) => {
      const at = received.get(id) ?? Date.now();
      received.set(id, at);
      return at;
    },
    wasRouted: async (id) => routed.has(id),
    markRouted: async (id) => {
      routed.add(id);
    },
    observe: async (id, agentCreated) => {
      documents.set(id, { agentCreated });
    },
    document: async (id) => documents.get(id),
    saveReceipt: async (r) => {
      receipts.set(r.deliveryId, r);
    },
    receipt: async (id) => receipts.get(id),
    saveFallbackComment: async (commentId) => {
      fallbackComments.add(commentId);
    },
    isFallbackComment: async (commentId) => fallbackComments.has(commentId),
  };
  const subscriptions = new MemoryAgentEventSubscriptionStore();
  const publisher = {
    publish: vi.fn(
      async (_data: Buffer, _attributes: Record<string, string>) => 'pubsub-id',
    ),
  };
  const resumeWork = vi.fn(async (): Promise<WorkResumeOutcome> => ({
    outcome: 'queued' as const,
  }));
  const publish = vi.fn(async (_job: OutlineSourceJob) => undefined);
  const drain = vi.fn(async () => undefined);
  const deps = {
    store,
    routing: { store: subscriptions, publisher, resumeWork },
    publish,
    drain,
  };
  const subscribe = async (
    target: AgentEventSubscription['target'],
    kinds?: string[],
    until?: string,
  ) => {
    const s: AgentEventSubscription = {
      id: `sub-${target.type === 'session' ? target.host : target.workId}`,
      key: `outline:doc:${doc}`,
      source: 'outline:doc',
      target,
      createdAt: notice.occurredAt,
      ...(kinds ? { kinds } : {}),
      ...(until ? { until } : {}),
    };
    await subscriptions.create(s);
    return s;
  };
  return {
    notices,
    documents,
    receipts,
    subscriptions,
    store,
    publisher,
    resumeWork,
    publish,
    drain,
    deps,
    subscribe,
  };
}
const report = {
  noticeId: id,
  outcome: 'accepted' as const,
  agentCreated: true,
};

describe('Outline routing and fallback ownership', () => {
  it.each(['session', 'work'] as const)(
    'does not invent a fallback after a lost terminal %s report response',
    async (type) => {
      const f = fixture();
      await f.subscribe(
        type === 'session'
          ? { type, host: 'pike', sessionId: 'a' }
          : { type, workId: 'w' },
        undefined,
        'comment',
      );
      await acceptOutlineSourceReport(report, f.deps);
      expect(await f.subscriptions.listForKey(`outline:doc:${doc}`)).toEqual(
        [],
      );
      // The successful response was lost. Signed intake can also repeat before
      // Pub/Sub's original job acknowledgment reached the service.
      await queueOutlineEvent(notice, f.store, async () => undefined);
      await acceptOutlineSourceReport(report, f.deps);
      expect(f.publish).not.toHaveBeenCalled();
      expect(
        type === 'session' ? f.publisher.publish : f.resumeWork,
      ).toHaveBeenCalledOnce();
    },
  );
  it('stores only signed identifiers before queueing the existing source host', async () => {
    const f = fixture();
    await queueOutlineEvent(notice, f.store, f.publish);
    expect(f.notices.get(id)).toEqual(notice);
    expect(f.publish).toHaveBeenCalledWith({ type: 'outline-event', notice });
  });
  it('routes to both hosts and native Work, with receipts only for session delivery', async () => {
    const f = fixture();
    await f.subscribe({ type: 'session', host: 'pike', sessionId: 'a' });
    await f.subscribe({ type: 'session', host: 'laforge', sessionId: 'b' });
    await f.subscribe({ type: 'work', workId: 'w' });
    expect((await acceptOutlineSourceReport(report, f.deps)).delivered).toBe(3);
    expect(
      f.publisher.publish.mock.calls.map(([, a]) => a.host).sort(),
    ).toEqual(['laforge', 'pike']);
    expect(f.receipts.size).toBe(2);
    expect(f.resumeWork).toHaveBeenCalledTimes(1);
    expect(f.drain).toHaveBeenCalledTimes(1);
    const repeated = await acceptOutlineSourceReport(report, f.deps);
    expect(repeated.delivered).toBe(0);
    expect(f.publisher.publish).toHaveBeenCalledTimes(2);
    expect(f.resumeWork).toHaveBeenCalledTimes(1);
  });
  it('refuses an unknown source notice and does not fabricate creator evidence', async () => {
    const f = fixture();
    f.notices.clear();
    await expect(acceptOutlineSourceReport(report, f.deps)).rejects.toThrow(
      'unknown',
    );
    expect(f.documents.size).toBe(0);
    expect(f.publisher.publish).not.toHaveBeenCalled();
  });
  it.each([
    'own-change',
    'untrusted-actor',
    'foreign-document',
    'no-text-change',
    'document-unavailable',
  ] as const)('does not route %s', async (outcome) => {
    const f = fixture();
    await f.subscribe({ type: 'session', host: 'pike', sessionId: 'a' });
    await acceptOutlineSourceReport({ ...report, outcome }, f.deps);
    expect(f.publisher.publish).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
  });
  it('delivers a verified shared-account creation to the peer but never posts a fallback for it', async () => {
    const f = fixture();
    const key = `outline:doc:${doc}`;
    const writer = { type: 'work', workId: 'a' } as const;
    const peer = { type: 'session', host: 'pike', sessionId: 'b' } as const;
    for (const [id, target] of [
      ['a', writer],
      ['b', peer],
    ] as const) {
      await f.subscriptions.create({
        id,
        key,
        source: 'outline:doc',
        target,
        excludeSelf: true,
        createdAt: notice.occurredAt,
      });
    }
    const operation = {
      key,
      operation: notice.objectId,
    };
    await f.subscriptions.recordComment(writer, operation, Date.now());
    await expect(
      acceptOutlineSourceReport({ ...report, outcome: 'own-change' }, f.deps),
    ).rejects.toThrow('Awaiting comment write receipt');
    expect(f.publisher.publish).toHaveBeenCalledTimes(1);
    expect(f.resumeWork).not.toHaveBeenCalled();
    await f.subscriptions.recordComment(
      writer,
      { ...operation, commentId: notice.objectId },
      Date.now(),
    );
    const handled = await acceptOutlineSourceReport(
      { ...report, outcome: 'own-change' },
      f.deps,
    );
    expect(handled.delivered).toBe(0);
    expect(f.resumeWork).not.toHaveBeenCalled();
    const [delivery] = f.receipts.keys();
    expect(
      await queueOutlineFallback(delivery, 'pike', f.store, f.publish),
    ).toBe(true);
    expect(f.publish).not.toHaveBeenCalled();
    // Later activity on the same provider object is a different action.
    const updateId = '00000000-0000-4000-8000-000000000008';
    f.notices.set(updateId, {
      ...notice,
      event: 'comments.update',
      deliveryId: updateId,
    });
    const updated = await acceptOutlineSourceReport(
      { ...report, noticeId: updateId },
      f.deps,
    );
    expect(f.resumeWork).toHaveBeenCalledTimes(1);
    expect(updated.delivered).toBe(2);
  });

  it('cannot report a delivery addressed to another host', async () => {
    const f = fixture();
    await f.subscribe({ type: 'session', host: 'laforge', sessionId: 'b' });
    await acceptOutlineSourceReport(report, f.deps);
    const deliveryId = [...f.receipts.keys()][0];
    expect(
      await queueOutlineFallback(deliveryId, 'pike', f.store, f.publish),
    ).toBe(false);
    expect(f.publish).not.toHaveBeenCalled();
    expect(
      await queueOutlineFallback(deliveryId, 'laforge', f.store, f.publish),
    ).toBe(true);
    expect(f.publish).toHaveBeenCalledWith({
      type: 'outline-fallback',
      id: outlineFallbackId(deliveryId),
      documentId: doc,
      parentCommentId: notice.objectId,
    });
  });
  it('falls back only after the last subscription ended undeliverable', async () => {
    const f = fixture();
    await acceptOutlineSourceReport(report, f.deps);
    expect(f.publish).not.toHaveBeenCalled();
    const s = await f.subscribe({
      type: 'session',
      host: 'pike',
      sessionId: 'a',
    });
    await f.subscriptions.settleRouted(s, 'earlier', true, true);
    await acceptOutlineSourceReport(report, f.deps);
    expect(f.publish).toHaveBeenCalledOnce();
  });
  it.each(['unsubscribe', 'until'] as const)(
    'suppresses fallback for a later notice after an intentional %s',
    async (stop) => {
      const f = fixture();
      const subscription = await f.subscribe(
        { type: 'session', host: 'pike', sessionId: 'a' },
        undefined,
        stop === 'until' ? 'comment' : undefined,
      );
      if (stop === 'unsubscribe') await f.subscriptions.delete(subscription.id);
      else await acceptOutlineSourceReport(report, f.deps);
      const nextId = '00000000-0000-4000-8000-000000000005';
      await f.store.saveNotice({ ...notice, deliveryId: nextId });
      await acceptOutlineSourceReport({ ...report, noticeId: nextId }, f.deps);
      expect(f.publish).not.toHaveBeenCalled();
    },
  );
  it('keeps fallback for a Work that permanently refuses its notice', async () => {
    const f = fixture();
    await f.subscribe({ type: 'work', workId: 'w' });
    f.resumeWork.mockResolvedValue({ outcome: 'refused', reason: 'closed' });
    await acceptOutlineSourceReport(report, f.deps);
    expect(f.publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'outline-fallback' }),
    );
  });
  it('preserves verified creator evidence while the document is unavailable', async () => {
    const f = fixture();
    await f.store.observe(doc, true);
    await acceptOutlineSourceReport(
      {
        ...report,
        outcome: 'document-unavailable',
        agentCreated: false,
      },
      f.deps,
    );
    expect((await f.store.document(doc))?.agentCreated).toBe(true);
  });
  it('respects intentional kind filters without writing an unsolicited fallback', async () => {
    const f = fixture();
    await f.store.observe(doc, true);
    await f.subscribe({ type: 'session', host: 'pike', sessionId: 'a' }, [
      'edit',
    ]);
    await acceptOutlineSourceReport(report, f.deps);
    expect(f.publisher.publish).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
  });
  it('retries a failed publish with the same receipt and delivery id', async () => {
    const f = fixture();
    await f.subscribe({ type: 'session', host: 'pike', sessionId: 'a' });
    f.publisher.publish.mockRejectedValueOnce(new Error('transport'));
    await expect(acceptOutlineSourceReport(report, f.deps)).rejects.toThrow(
      'failed',
    );
    const receiptId = [...f.receipts.keys()][0];
    await acceptOutlineSourceReport(report, f.deps);
    expect([...f.receipts.keys()]).toEqual([receiptId]);
    expect(
      f.publisher.publish.mock.calls.map(([, a]) => a.delivery_id),
    ).toEqual([receiptId, receiptId]);
  });
  it('constructs links and event ids only from validated metadata', () => {
    expect(normalizedOutlineEvent(notice)).toEqual({
      id: `outline.${id}`,
      key: `outline:doc:${doc}`,
      kind: 'comment',
      occurredAt: notice.occurredAt,
      actor: notice.actorId,
      link: `https://outline.lan.jlapenna.net/doc/${doc}?commentId=${notice.objectId}`,
    });
  });
});

describe('Outline artifact feedback marks', () => {
  const key = `outline:doc:${doc}`;
  async function marks() {
    const f = fixture();
    const artifacts = new MemoryArtifactStore();
    await artifacts.upsert({
      input: {
        uri: `lcars://artifact/outline/${doc}`,
        provider: 'outline',
        externalId: doc,
        title: 'Plan',
        watchKey: key,
        totalFiles: 0,
        files: [],
        source: 'register',
      },
      owner: { kind: 'session', host: 'pike', sessionId: 'session-1' },
      now: new Date('2026-11-25T00:00:00Z'),
    });
    const report = (
      outcome: 'accepted' | 'own-change',
      change: Partial<OutlineEventNotice> = {},
    ) =>
      f.store
        .saveNotice({ ...notice, ...change })
        .then(() =>
          acceptOutlineSourceReport(
            { noticeId: id, outcome, agentCreated: true },
            { ...f.deps, artifacts },
          ),
        );
    const fresh = async () => {
      const [record] = await artifacts.listAll();
      return hasNewFeedback(record ?? {});
    };
    return { f, report, fresh };
  }

  it('marks with nobody subscribed and clears on an agent reply', async () => {
    const { report, fresh } = await marks();
    await report('accepted');
    expect(await fresh()).toBe(true);
    await report('own-change', { occurredAt: '2026-11-26T02:00:00Z' });
    expect(await fresh()).toBe(false);
  });

  it('never goes back to an older state for a late or repeated event', async () => {
    const { report, fresh } = await marks();
    await report('own-change', { occurredAt: '2026-11-26T02:00:00Z' });
    await report('accepted');
    await report('accepted');
    expect(await fresh()).toBe(false);
  });

  it('does not reopen answered feedback when a fast-clock notice is replayed', async () => {
    const { report, fresh } = await marks();
    vi.useFakeTimers();
    try {
      vi.setSystemTime('2026-11-26T01:00:00Z');
      const ahead = { occurredAt: '2026-11-26T01:02:00Z' };
      await report('accepted', ahead);
      await report('own-change', { occurredAt: '2026-11-26T01:00:30Z' });
      vi.setSystemTime('2026-11-26T01:01:00Z');
      await report('accepted', ahead);
      expect(await fresh()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the first receipt time in the stored notice', async () => {
    const docs = new Map<string, Record<string, unknown>>();
    const ref = (path: string) => ({
      path,
      set: async (data: Record<string, unknown>) => {
        docs.set(path, { ...docs.get(path), ...data });
      },
      get: async () => ({
        exists: docs.has(path),
        data: () => docs.get(path),
      }),
    });
    const firestore = {
      collection: () => ({ doc: ref }),
      runTransaction: async (run: (tx: unknown) => unknown) =>
        run({
          get: (r: ReturnType<typeof ref>) => r.get(),
          set: (r: ReturnType<typeof ref>, data: Record<string, unknown>) =>
            r.set(data),
        }),
    };
    const store = new FirestoreOutlineEventStore(() => firestore as never);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      await store.saveNotice(notice);
      expect(await store.receivedAt(id)).toBe(1_000);
      vi.setSystemTime(2_000);
      await store.saveNotice(notice);
      expect(await store.receivedAt(id)).toBe(1_000);
      expect(await store.notice(id)).toEqual(notice);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores LCARS's own session-ended comment", async () => {
    const { f, report, fresh } = await marks();
    await report('accepted');
    await f.store.saveReceipt({ deliveryId: 'd1', host: 'pike', notice });
    await queueOutlineFallback('d1', 'pike', f.store, f.publish);
    const [job] = f.publish.mock.calls[0] ?? [];
    if (job?.type !== 'outline-fallback') throw new Error('no fallback queued');
    await report('own-change', {
      objectId: outlineFallbackCommentId(job.id),
      occurredAt: '2026-11-26T02:00:00Z',
    });
    expect(await fresh()).toBe(true);
  });
});
