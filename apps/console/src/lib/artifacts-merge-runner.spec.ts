import { artifactRecordId } from '@agent-lcars/work';
import { describe, expect, it, vi } from 'vitest';

import { fakeFirestore } from './artifacts-firestore.test-fake';
import {
  ARTIFACT_MERGE_BATCH,
  mergeLegacyArtifacts,
} from './artifacts-merge-runner';

vi.mock('server-only', () => ({}));

const uri = (n: number) => `lcars://artifact/x1c/job-${n}`;

function legacy(n: number, sessionId: string, extra: Data = {}): Data {
  return {
    uri: uri(n),
    provider: 'x1c',
    externalId: `job-${n}`,
    title: sessionId,
    revision: 1,
    totalFiles: 0,
    files: [],
    owner: { kind: 'session', host: 'pike', sessionId },
    source: 'cli',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...extra,
  };
}

const later = () => Date.now() + 60_000;

describe('mergeLegacyArtifacts', () => {
  it('merges in batches, finishes after a clean pass and then does nothing', async () => {
    const db = fakeFirestore();
    const count = ARTIFACT_MERGE_BATCH;
    for (let n = 0; n < count; n += 1) {
      db.artifacts.set(`a-${n}`, legacy(n, 's1'));
      db.artifacts.set(`b-${n}`, legacy(n, 's2'));
    }
    for (let tick = 0; tick < 5 && !db.state()?.['done']; tick += 1) {
      await mergeLegacyArtifacts(db.firestore, later());
    }
    expect(db.state()).toMatchObject({
      done: true,
      merged: count,
      unmerged: 0,
    });
    expect(db.artifacts.size).toBe(count);
    expect(db.artifacts.get(artifactRecordId(uri(0)))).toMatchObject({
      usedBy: expect.arrayContaining(['session:pike:s1', 'session:pike:s2']),
    });

    db.artifacts.set('late', legacy(0, 's3'));
    await mergeLegacyArtifacts(db.firestore, later());
    expect(db.artifacts.has('late')).toBe(true);
  });

  it('starts no batch past the deadline', async () => {
    const db = fakeFirestore();
    db.artifacts.set('a', legacy(1, 's1'));
    await mergeLegacyArtifacts(db.firestore, Date.now() - 1);
    expect([...db.artifacts.keys()]).toEqual(['a']);
    expect(db.state()).toBeUndefined();
  });

  it('retries a failed artifact on a later pass', async () => {
    const db = fakeFirestore();
    db.artifacts.set('a', legacy(1, 's1'));
    db.failing.add(uri(1));
    await mergeLegacyArtifacts(db.firestore, later());
    expect(db.state()).toMatchObject({ done: false });
    db.failing.clear();
    await mergeLegacyArtifacts(db.firestore, later());
    await mergeLegacyArtifacts(db.firestore, later());
    expect([...db.artifacts.keys()]).toEqual([artifactRecordId(uri(1))]);
    expect(db.state()).toMatchObject({ done: true, merged: 1 });
  });

  it('keeps and counts records whose merge would exceed the size bound', async () => {
    const db = fakeFirestore();
    const files = Array.from({ length: 32 }, (_, i) => ({
      name: `${i}-${'f'.repeat(250)}`,
      viewerUrl: `https://example.test/${'u'.repeat(720)}`,
    }));
    db.artifacts.set('a', legacy(1, 's1', { files, totalFiles: 32 }));
    db.artifacts.set('b', legacy(1, 's2'));
    await mergeLegacyArtifacts(db.firestore, later());
    expect([...db.artifacts.keys()]).toEqual(['a', 'b']);
    expect(db.state()).toMatchObject({ done: true, merged: 0, unmerged: 2 });
  });
});
