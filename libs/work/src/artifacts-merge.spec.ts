import { describe, expect, it } from 'vitest';

import { type ArtifactOwner, artifactRecordId } from './artifacts';
import { planArtifactMerge, type StoredArtifact } from './artifacts-merge';

const URI = 'lcars://artifact/outline/11111111-2222-3333-4444-555555555555';
const JOB = 'a'.repeat(64);

function stored(
  id: string,
  owner: ArtifactOwner,
  updatedAt: string,
): StoredArtifact {
  return {
    id,
    data: {
      id,
      uri: URI,
      provider: 'outline',
      externalId: '11111111-2222-3333-4444-555555555555',
      title: id,
      revision: 1,
      totalFiles: 0,
      files: [],
      owner,
      ...(owner.kind === 'work' && owner.jobOccurrence
        ? { jobOccurrence: owner.jobOccurrence }
        : {}),
      source: 'cli',
      createdAt: updatedAt,
      updatedAt,
    },
  };
}

describe('planArtifactMerge', () => {
  const records = [
    stored(
      'by-session',
      { kind: 'session', host: 'pike', sessionId: 's1' },
      '2026-12-01T00:00:00.000Z',
    ),
    stored(
      'by-work',
      { kind: 'work', workId: 'w1', jobOccurrence: JOB },
      '2026-12-03T00:00:00.000Z',
    ),
    stored(
      'by-issue',
      { kind: 'github', repo: 'o/r', issue: 7, latestRunId: 'run-1' },
      '2026-12-02T00:00:00.000Z',
    ),
  ];

  it('keeps the newest record with every owner in usedBy', () => {
    const plan = planArtifactMerge(records);
    expect(plan?.write).toMatchObject({
      id: artifactRecordId(URI),
      title: 'by-work',
      usedBy: ['session:pike:s1', 'github:o/r#7', `job:${JOB}`, 'work:w1'],
    });
    expect(plan?.deleteIds).toEqual(['by-session', 'by-work', 'by-issue']);
  });

  it('keeps the published fields a newer capture or register lacks', () => {
    const published = stored(
      'published',
      { kind: 'session', host: 'pike', sessionId: 's1' },
      '2026-12-01T00:00:00.000Z',
    );
    const capture = stored(
      'capture',
      { kind: 'session', host: 'pike', sessionId: 's2' },
      '2026-12-02T00:00:00.000Z',
    );
    const plan = planArtifactMerge([
      {
        id: published.id,
        data: {
          ...published.data,
          repository: 'o/r',
          remoteRevision: 4,
          totalFiles: 1,
          files: [{ name: 'a.png' }],
        },
      },
      { id: capture.id, data: { ...capture.data, source: 'hook-passive' } },
    ]);
    expect(plan?.write).toMatchObject({
      title: 'published',
      owner: { sessionId: 's1' },
      repository: 'o/r',
      remoteRevision: 4,
      totalFiles: 1,
    });
    expect(plan?.write.usedBy).toEqual(['session:pike:s2', 'session:pike:s1']);
  });

  it('takes the manifest of the latest publish, even an empty one', () => {
    const owner = { kind: 'session', host: 'pike', sessionId: 's1' } as const;
    const withFile = stored('png', owner, '2026-12-01T00:00:00.000Z');
    const plan = planArtifactMerge([
      {
        id: withFile.id,
        data: { ...withFile.data, totalFiles: 1, files: [{ name: 'a.png' }] },
      },
      stored('markdown', owner, '2026-12-02T00:00:00.000Z'),
    ]);
    expect(plan?.write).toMatchObject({ totalFiles: 0, files: [] });
  });

  it('keeps the oldest record\u2019s repository scope, even when absent', () => {
    const owner = { kind: 'session', host: 'pike', sessionId: 's1' } as const;
    const newer = stored('scoped', owner, '2026-12-02T00:00:00.000Z');
    const plan = planArtifactMerge([
      stored('unscoped', owner, '2026-12-01T00:00:00.000Z'),
      { id: newer.id, data: { ...newer.data, repository: 'o/r' } },
    ]);
    expect(plan?.write.repository).toBeUndefined();
  });

  it('changes nothing on a second run', () => {
    const merged = planArtifactMerge(records)!.write;
    expect(
      planArtifactMerge([{ id: merged.id, data: merged }]),
    ).toBeUndefined();
  });

  it('folds old records into one the new code already wrote', () => {
    const merged = planArtifactMerge(records)!.write;
    const plan = planArtifactMerge([
      { id: merged.id, data: merged },
      stored(
        'late',
        { kind: 'session', host: 'pike', sessionId: 's2' },
        '2026-12-01T00:00:00.000Z',
      ),
    ]);
    expect(plan?.write.usedBy).toContain('session:pike:s2');
    expect(plan?.write.owner).toEqual(merged.owner);
    expect(plan?.deleteIds).toEqual(['late']);
  });
});
