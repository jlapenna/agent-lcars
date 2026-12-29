import { SessionDoc, SessionWrite } from '@agent-lcars/telemetry';
import { FieldValue } from '@google-cloud/firestore';
import { FakeFirestore } from 'firestore-jest-mock';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createFirestoreStore } from './store';

let fakeFirestore: InstanceType<typeof FakeFirestore>;

vi.mock('@google-cloud/firestore', async () => ({
  ...(await vi.importActual('@google-cloud/firestore')),
  Firestore: vi.fn().mockImplementation(function FakeFirestoreCtor() {
    return fakeFirestore;
  }),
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

describe('a deleted transcript', () => {
  beforeEach(() => {
    fakeFirestore = new FakeFirestore(
      {
        sessions: [
          { id: 'gone', transcriptArchive: { status: 'deleted' }, turns: 9 },
          { id: 'kept', turns: 9 },
        ],
      },
      { mutable: true },
    );
  });

  it('covers the subagents of its session', async () => {
    const store = createFirestoreStore({ projectId: 'p' });
    expect(await store.isTranscriptDeleted('gone')).toBe(true);
    expect(await store.isTranscriptDeleted('gone--subagent--a1')).toBe(true);
    expect(await store.isTranscriptDeleted('kept')).toBe(false);
    expect(await store.isTranscriptDeleted('new')).toBe(false);
  });

  it('keeps its entry from being written again', async () => {
    const store = createFirestoreStore({ projectId: 'p' });
    await store.upsertSession(sessionWrite({ sessionId: 'gone' }));
    await store.upsertSession(sessionWrite({ sessionId: 'kept' }));
    await store.upsertSession(
      sessionWrite({ sessionId: 'gone--subagent--new' }),
    );
    const turns = async (id: string) =>
      (await fakeFirestore.collection('sessions').doc(id).get()).data()?.[
        'turns'
      ];
    expect(await turns('gone')).toBe(9);
    expect(await turns('kept')).toBe(1);
    expect(await turns('gone--subagent--new')).toBeUndefined();
  });
});

describe('createFirestoreStore', () => {
  beforeEach(() => {
    fakeFirestore = new FakeFirestore({}, { mutable: true });
  });

  it('updates spend while preserving reported cost omitted from a later write', async () => {
    const store = createFirestoreStore({ projectId: 'test-project' });
    await store.upsertSession(sessionWrite({ totalCostUsd: 2.5 }));

    await store.upsertSession(
      sessionWrite({
        tokens: {
          inputTokens: 100,
          outputTokens: 50,
          cacheCreationTokens: 20,
          cacheReadTokens: 50,
        },
      }),
    );

    const snap = await fakeFirestore
      .collection('sessions')
      .doc('session-1')
      .get();
    expect(snap.data()?.['spend']).toEqual({ tokens: 180, costUsd: 2.5 });
  });

  it('maps clearFields to FieldValue.delete() sentinels in the write', async () => {
    const store = createFirestoreStore({ projectId: 'test-project' });

    await store.upsertSession(sessionWrite({}, ['status', 'statusUpdatedAt']));

    const snap = await fakeFirestore
      .collection('sessions')
      .doc('session-1')
      .get();
    // FieldValue.delete() is a singleton sentinel (same instance every
    // call) in the real @google-cloud/firestore SDK, so reference equality
    // is the correct, exact assertion here — the FakeFirestore double
    // records whatever was passed to `.set()` without interpreting the
    // sentinel (it doesn't actually delete fields), which is exactly the
    // boundary this store module owns: translating clearFields into the
    // right sentinel, not simulating Firestore's own delete semantics.
    expect(snap.data()?.['status']).toBe(FieldValue.delete());
    expect(snap.data()?.['statusUpdatedAt']).toBe(FieldValue.delete());
  });

  it('gives an existing entry only the transcript when it could not be reduced', async () => {
    const store = createFirestoreStore({ projectId: 'test-project' });
    const read = async (id: string) =>
      (await fakeFirestore.collection('sessions').doc(id).get()).data();
    const unread = {
      source: 'issue-agent',
      liveness: 'ended',
      turns: 0,
      transcriptArchive: { status: 'deleted' },
    } as const;
    const resumable = {
      ...unread,
      transcriptGcsUri: 'gs://b/runs/2/antigravity/session-1.jsonl',
      resumeGcsUri: 'gs://b/runs/2/antigravity/session-1.resume.json',
      renderable: true,
    } as const;
    const write = async (doc: Partial<SessionDoc>) =>
      store.upsertSession({ ...sessionWrite(doc), transcriptOnly: true });
    await store.upsertSession(sessionWrite({ turns: 7, title: 'Kept' }));

    await write(resumable);
    expect(await read('session-1')).toMatchObject({
      ...resumable,
      source: 'cli',
      turns: 7,
      title: 'Kept',
    });

    await write(unread);
    expect(await read('session-1')).toMatchObject({
      title: 'Kept',
      transcriptGcsUri: FieldValue.delete(),
      resumeGcsUri: FieldValue.delete(),
      renderable: FieldValue.delete(),
    });

    await write({ ...unread, sessionId: 'session-2' });
    expect(await read('session-2')).toMatchObject(unread);
  });

  it('requests no field deletions when clearFields is empty', async () => {
    const store = createFirestoreStore({ projectId: 'test-project' });

    await store.upsertSession(sessionWrite());

    const snap = await fakeFirestore
      .collection('sessions')
      .doc('session-1')
      .get();
    expect(snap.data()).not.toHaveProperty('status');
    expect(snap.data()).not.toHaveProperty('statusUpdatedAt');
  });
});
