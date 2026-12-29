import { Timestamp } from '@google-cloud/firestore';
import { getApps, initializeApp } from 'firebase-admin/app';
import {
  FieldValue,
  Firestore,
  getFirestore as getAdminFirestore,
} from 'firebase-admin/firestore';
import { FakeFirestore } from 'firestore-jest-mock';
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { SessionDoc, SessionWrite } from '../lib/types';
import {
  _resetForTesting,
  getAgentTelemetryWriterFirestore,
  listSessionDocsWrittenSince,
  sumSessionTokensActiveSince,
  upsertSession,
} from './store';

vi.mock('firebase-admin/app', () => ({
  getApps: vi.fn().mockReturnValue([]),
  initializeApp: vi.fn().mockReturnValue({}),
}));

vi.mock('firebase-admin/firestore', async () => ({
  getFirestore: vi.fn(),
  Timestamp: (await vi.importActual('@google-cloud/firestore')).Timestamp,
  FieldValue: (await vi.importActual('@google-cloud/firestore')).FieldValue,
  FieldPath: (await vi.importActual('@google-cloud/firestore')).FieldPath,
}));

vi.mock('@agent-lcars/util-server', async () => ({
  ...(await vi.importActual('@agent-lcars/util-server')),
  getProjectId: vi.fn().mockReturnValue('test-project'),
  getFirestoreEmulatorHost: vi.fn().mockReturnValue(undefined),
}));

function sessionDoc(overrides: Partial<SessionDoc> = {}): SessionDoc {
  return {
    sessionId: 'session-1',
    source: 'cli',
    liveness: 'live',
    startedAt: '2026-07-10T10:00:00.000Z',
    lastActivityAt: '2026-07-10T10:05:00.000Z',
    turns: 1,
    toolCallCounts: {},
    tokens: {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    },
    deliverables: { prNumbers: [], commitShas: [] },
    ...overrides,
  } as SessionDoc;
}

function sessionWrite(
  overrides: Partial<SessionDoc> = {},
  clearFields: SessionWrite['clearFields'] = [],
): SessionWrite {
  return { doc: sessionDoc(overrides), clearFields };
}

describe('agent-telemetry store', () => {
  let fakeFirestore: Firestore;

  beforeEach(() => {
    vi.clearAllMocks();
    _resetForTesting();
    fakeFirestore = new FakeFirestore(
      {},
      { mutable: true },
    ) as unknown as Firestore;
    (getApps as Mock).mockReturnValue([]);
    (initializeApp as Mock).mockReturnValue({});
    (getAdminFirestore as Mock).mockReturnValue(fakeFirestore);
  });

  describe('getAgentTelemetryWriterFirestore', () => {
    it('uses the isolated project default database', () => {
      getAgentTelemetryWriterFirestore();

      expect(getAdminFirestore).toHaveBeenCalledWith(
        expect.anything(),
        '(default)',
      );
    });

    it('caches the client across calls instead of re-initializing', () => {
      const a = getAgentTelemetryWriterFirestore();
      const b = getAgentTelemetryWriterFirestore();

      expect(a).toBe(b);
      expect(getAdminFirestore).toHaveBeenCalledTimes(1);
      expect(initializeApp).toHaveBeenCalledTimes(1);
    });

    it('reuses an already-initialized app rather than creating a new one', () => {
      (getApps as Mock).mockReturnValue([{ name: '[DEFAULT]' }]);

      getAgentTelemetryWriterFirestore();

      expect(initializeApp).not.toHaveBeenCalled();
    });
  });

  describe('upsertSession', () => {
    it('writes a session doc at sessions/{sessionId}', async () => {
      const doc = sessionDoc();

      await upsertSession({ doc, clearFields: [] });

      const snap = await fakeFirestore
        .collection('sessions')
        .doc('session-1')
        .get();
      expect(snap.exists).toBe(true);
      expect(snap.data()).toEqual({
        ...doc,
        spend: { tokens: 0, costUsd: 0 },
        writtenAt: expect.anything(),
      });
    });

    it('merges rather than overwrites on repeated upserts', async () => {
      await upsertSession(sessionWrite({ turns: 1 }));
      await upsertSession(sessionWrite({ turns: 2 }));

      const snap = await fakeFirestore
        .collection('sessions')
        .doc('session-1')
        .get();
      expect(snap.data()?.['turns']).toBe(2);
    });

    it('maps clearFields to FieldValue.delete() sentinels in the write', async () => {
      await upsertSession(sessionWrite({}, ['status', 'statusUpdatedAt']));

      const snap = await fakeFirestore
        .collection('sessions')
        .doc('session-1')
        .get();
      // See apps/telemetry-watcher/src/lib/store.spec.ts's equivalent test
      // for why reference equality against the singleton sentinel is the
      // correct assertion here (FakeFirestore doesn't simulate Firestore's
      // own delete semantics; this store module's job is only to translate
      // clearFields into the right sentinel).
      expect(snap.data()?.['status']).toBe(FieldValue.delete());
      expect(snap.data()?.['statusUpdatedAt']).toBe(FieldValue.delete());
    });

    it('requests no field deletions when clearFields is empty', async () => {
      await upsertSession(sessionWrite());

      const snap = await fakeFirestore
        .collection('sessions')
        .doc('session-1')
        .get();
      expect(snap.data()).not.toHaveProperty('status');
      expect(snap.data()).not.toHaveProperty('statusUpdatedAt');
    });
  });

  describe('listSessionDocsWrittenSince', () => {
    it('reads by the writtenAt stamp, drops it from the doc, and returns the read time', async () => {
      const since = Timestamp.fromMillis(1_000);
      const readTime = Timestamp.fromMillis(2_000);
      const where = vi.fn().mockReturnValue({
        get: async () => ({
          docs: [
            {
              data: () => ({
                ...sessionDoc({ agent: 'claude-code' }),
                expireAt: Timestamp.fromDate(new Date('2027-01-01T00:00:00Z')),
                writtenAt: Timestamp.fromMillis(1_500),
              }),
            },
          ],
          readTime,
        }),
      });
      const firestore = { collection: () => ({ where }) };

      const result = await listSessionDocsWrittenSince(
        firestore as never,
        since,
      );

      expect(where).toHaveBeenCalledWith('writtenAt', '>=', since);
      expect(result.readTime).toBe(readTime);
      expect(result.docs).toHaveLength(1);
      expect(result.docs[0]).not.toHaveProperty('writtenAt');
      expect(result.docs[0]?.expireAt).toBe('2027-01-01T00:00:00.000Z');
    });
  });

  describe('sumSessionTokensActiveSince', () => {
    it('sums indexed spend.tokens over the second-precision activity bound', async () => {
      const aggregate = vi.fn().mockReturnValue({
        get: async () => ({ data: () => ({ tokens: 1_234 }) }),
      });
      const where = vi.fn().mockReturnValue({ aggregate });
      const collection = vi.fn().mockReturnValue({ where });

      const total = await sumSessionTokensActiveSince(
        { collection } as never,
        '2026-12-17T12:00:00.500Z',
      );

      expect(total).toBe(1_234);
      expect(collection).toHaveBeenCalledWith('sessions');
      expect(where).toHaveBeenCalledWith(
        'lastActivityAt',
        '>=',
        '2026-12-17T12:00:00.',
      );
      const [spec] = aggregate.mock.calls[0] as [
        Record<string, { aggregateType: string }>,
      ];
      expect(spec['tokens']?.aggregateType).toBe('sum');
    });
  });
});
