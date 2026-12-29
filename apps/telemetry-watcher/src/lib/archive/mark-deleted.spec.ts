import { FieldValue, type Firestore } from '@google-cloud/firestore';
import { describe, expect, it } from 'vitest';

import { markTranscriptDeleted } from './mark-deleted';

type Data = Record<string, unknown>;
const DELETED = { status: 'deleted' };
const available = {
  status: 'available',
  mainFile: 'gs://b/runs/1/codex/s1.jsonl',
  folder: 'gs://b/runs/1/codex/s1/',
  bytes: 1,
  sourceBytes: 1,
  uploadedAt: '2026-12-30T00:00:00.000Z',
  expiresAt: '2027-03-30T00:00:00.000Z',
};

/** Enough of Firestore for the lookup, the ID range and the updates. */
function database(entries: Record<string, Data>) {
  const updates: Record<string, Data> = {};
  const snapshot = (id: string) => ({
    id,
    ref: id,
    exists: id in entries,
    get: (field: string) => entries[id]?.[field],
  });
  const update = (ref: string, data: Data) => {
    updates[ref] = data;
  };
  const range = (ids: string[]) => ({
    where: (field: unknown, operator: string, bound: string) =>
      range(
        ids.filter((id) =>
          operator === '=='
            ? entries[id]?.[String(field)] === bound
            : operator === '<'
              ? id < bound
              : id >= bound,
        ),
      ),
    select: () => ({ get: async () => ({ docs: ids.map(snapshot) }) }),
  });
  const firestore = {
    collection: () => ({
      doc: (id: string) => id,
      ...range(Object.keys(entries)),
    }),
    runTransaction: (run: (transaction: unknown) => unknown) =>
      run({ get: async (id: string) => snapshot(id), update }),
    batch: () => ({ update, commit: async () => undefined }),
  } as unknown as Firestore;
  return { firestore, updates };
}

describe('markTranscriptDeleted', () => {
  it('marks a host session and its subagents, and names a shared copy', async () => {
    const { firestore, updates } = database({
      s1: { source: 'cli', transcriptGcsUri: 'gs://old/shared' },
      's1--subagent--a': { source: 'cli' },
      's1--subagent--b': { source: 'cli' },
      s10: { source: 'cli' },
      's10--subagent--a': { source: 'cli' },
    });
    expect(await markTranscriptDeleted(firestore, 's1')).toEqual({
      outcome: 'marked',
      sharedCopy: true,
    });
    const change = { transcriptArchive: DELETED };
    expect(updates).toEqual({
      s1: change,
      's1--subagent--a': change,
      's1--subagent--b': change,
    });
  });

  it('names the sessions it started that have IDs of their own', async () => {
    const { firestore, updates } = database({
      s1: { source: 'cli' },
      's1--subagent--a': { source: 'cli', parentSessionId: 's1' },
      child: { source: 'cli', parentSessionId: 's1' },
      gone: {
        source: 'cli',
        parentSessionId: 's1',
        transcriptArchive: DELETED,
      },
    });
    expect((await markTranscriptDeleted(firestore, 's1')).children).toEqual([
      'child',
    ]);
    expect(Object.keys(updates)).toEqual(['s1', 's1--subagent--a']);
  });

  it('clears every address of a runner session together', async () => {
    const { firestore, updates } = database({
      s1: {
        source: 'issue-agent',
        transcriptGcsUri: available.mainFile,
        transcriptArchive: available,
      },
    });
    expect((await markTranscriptDeleted(firestore, 's1')).outcome).toBe(
      'marked',
    );
    const gone = FieldValue.delete();
    expect(updates['s1']).toEqual({
      transcriptArchive: DELETED,
      transcriptGcsUri: gone,
      resumeGcsUri: gone,
      renderable: gone,
    });
  });

  it('leaves and names an older runner transcript of a subagent', async () => {
    const legacy = 's1--subagent--old';
    const { firestore, updates } = database({
      s1: {
        source: 'issue-agent',
        transcriptGcsUri: available.mainFile,
        transcriptArchive: available,
      },
      [legacy]: { source: 'issue-agent', transcriptGcsUri: 'gs://old/x' },
      's1--subagent--new': {
        source: 'issue-agent',
        transcriptGcsUri: available.mainFile,
        transcriptArchive: available,
      },
    });
    expect(await markTranscriptDeleted(firestore, 's1')).toMatchObject({
      outcome: 'marked',
      notArchived: [legacy],
    });
    expect(Object.keys(updates)).toEqual(['s1', 's1--subagent--new']);
  });

  it('changes nothing for an unknown session or an old runner transcript', async () => {
    const { firestore, updates } = database({
      old: { source: 'issue-agent', transcriptGcsUri: 'gs://old/x' },
    });
    expect(await markTranscriptDeleted(firestore, 'old')).toEqual({
      outcome: 'not_archived',
    });
    expect(await markTranscriptDeleted(firestore, 'none')).toEqual({
      outcome: 'unknown',
    });
    expect(updates).toEqual({});
  });
});
