// @vitest-environment node
import { createHash } from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
  files: new Map<string, { version: string; text: string }>(),
  query: vi.fn(),
  erase: vi.fn(),
  onRead: vi.fn(),
}));
vi.mock('./bigquery', () => ({
  runBigQuery: mocks.query,
  runBigQueryJob: (_job: string, query: unknown) => mocks.query(query),
  eraseBigQueryJob: mocks.erase,
}));
vi.mock('@google-cloud/firestore', () => ({
  Firestore: class {
    collection() {
      const ref = (id: string): Record<string, unknown> => ({
        id,
        firestore: this,
        get: async () => ({ data: () => mocks.docs.get(id) }),
        delete: async () => mocks.docs.delete(id),
      });
      return {
        doc: ref,
      };
    }
    async runTransaction(run: (tx: unknown) => Promise<void>) {
      await run({
        get: (ref: { get: () => unknown }) => ref.get(),
        set: (ref: { id: string }, data: Record<string, unknown>) =>
          mocks.docs.set(ref.id, data),
        delete: (ref: { id: string }) => mocks.docs.delete(ref.id),
      });
    }
  },
}));
vi.mock('@agent-lcars/telemetry/server', () => ({
  MAX_RUNNER_TRANSCRIPT_LINE_BYTES: 128 * 1024 * 1024,
  openTranscriptFile: async (uri: string) => mocks.files.get(uri),
  fetchSessionTranscript: async (uri: string) => mocks.files.get(uri)?.text,
  fetchSessionTranscriptByteRange: async (
    uri: string,
    { startOffset }: { startOffset: number },
  ) => {
    const text = mocks.files.get(uri)?.text ?? '';
    await mocks.onRead();
    return { chunk: Buffer.from(text).subarray(startOffset), eof: true };
  },
}));

import { indexArchivedObject } from './transcript-index';

const session = '3a3a2074-bcd9-44a9-a692-292f19b60d7e';
const name = `hosts/pike/claude-code/${session}/${session}.jsonl`;
const uri = `gs://archive/${name}`;
const fileKey = createHash('sha256').update(name).digest('hex');
const line = (text: string) =>
  `${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`;

function upload(version: string, ...texts: string[]) {
  mocks.files.set(uri, { version, text: texts.map(line).join('') });
  return {
    name,
    uri,
    generation: version,
    time: new Date('2027-01-01T20:00:00Z'),
  };
}
const statements = (verb: string) =>
  mocks.query.mock.calls
    .map(([query]) => query)
    .filter(({ sql }) => sql.startsWith(verb));
const inserted = () =>
  statements('INSERT').flatMap(({ parameters }) =>
    JSON.parse(parameters.rows).map((row: { text: string }) => [
      parameters.revision,
      row.text,
    ]),
  );

beforeEach(() => {
  mocks.docs.clear();
  mocks.files.clear();
  mocks.query.mockReset().mockResolvedValue([]);
  mocks.erase.mockReset().mockResolvedValue(undefined);
  vi.stubEnv('PROJECT_ID', 'agent-lcars');
  vi.stubEnv('DISPATCH_FIRESTORE_DATABASE_ID', 'dispatch-controller');
});

describe('indexArchivedObject', () => {
  it('adds only what a later upload appended', async () => {
    await indexArchivedObject(upload('1', 'one', 'two'));
    expect(
      await indexArchivedObject(upload('2', 'one', 'two', 'three')),
    ).toMatchObject({ outcome: 'indexed', passages: 1, revision: 1 });
    expect(inserted()).toEqual([
      [1, 'one'],
      [1, 'two'],
      [1, 'three'],
    ]);
    expect(statements('DELETE')).toEqual([]);
  });

  it('stores a rewritten file again and deletes what it replaced', async () => {
    await indexArchivedObject(upload('1', 'key abc', 'two'));
    await indexArchivedObject(upload('2', 'key [removed]', 'two'));
    expect(inserted().slice(2)).toEqual([
      [2, 'key [removed]'],
      [2, 'two'],
    ]);
    expect(statements('DELETE')).toMatchObject([
      { parameters: { session, file: name, revision: 2 } },
    ]);
  });

  it('removes replaced text even when an earlier attempt failed', async () => {
    await indexArchivedObject(upload('1', 'key abc'));
    mocks.query.mockImplementation(async ({ sql }) => {
      if (sql.startsWith('DELETE')) throw new Error('unavailable');
      return [];
    });
    const replaced = upload('2', 'key [removed]');
    await expect(indexArchivedObject(replaced)).rejects.toThrow();
    mocks.query.mockReset().mockResolvedValue([]);
    expect(await indexArchivedObject(replaced)).toMatchObject({
      outcome: 'indexed',
      revision: 3,
    });
    expect(statements('DELETE')).toMatchObject([
      { parameters: { session, file: name, revision: 3 } },
    ]);
    expect(await indexArchivedObject(replaced)).toEqual({ outcome: 'current' });
  });

  it('removes what a failed first attempt wrote, which a later file may not hold', async () => {
    // The rows may be in place although the answer was lost.
    mocks.query.mockRejectedValueOnce(new Error('timeout'));
    await expect(indexArchivedObject(upload('1', 'key abc'))).rejects.toThrow();
    const [[job]] = mocks.erase.mock.calls;
    mocks.erase.mockClear();
    await indexArchivedObject(upload('2', 'key [removed]'));
    // It is stopped and erased before its rows are deleted.
    expect(mocks.erase.mock.calls[0]).toEqual([job]);
    expect(inserted().at(-1)).toEqual([2, 'key [removed]']);
    expect(statements('DELETE')).toMatchObject([
      { parameters: { session, file: name, revision: 2 } },
    ]);
  });

  it('does nothing for a repeat, a replaced file or one it does not read', async () => {
    const first = upload('1', 'one');
    await indexArchivedObject(first);
    expect(await indexArchivedObject(first)).toEqual({ outcome: 'current' });
    upload('2', 'one');
    expect(await indexArchivedObject(first)).toEqual({ outcome: 'superseded' });
    expect(
      await indexArchivedObject({
        ...first,
        name: `hosts/worf/openclaw/${session}/trace.jsonl`,
      }),
    ).toEqual({ outcome: 'ignored' });
    expect(inserted()).toHaveLength(1);
  });

  it('deletes the passages of a deleted file, until that succeeds', async () => {
    const first = upload('1', 'one');
    await indexArchivedObject(first);
    mocks.files.clear();
    mocks.query.mockRejectedValueOnce(new Error('unavailable'));
    await expect(indexArchivedObject(first)).rejects.toThrow();
    expect(await indexArchivedObject(first)).toEqual({ outcome: 'deleted' });
    expect(statements('DELETE').at(-1)).toMatchObject({
      parameters: { session, file: name },
    });
    expect(mocks.docs.size).toBe(0);
    // Nothing is remembered of it, and it may still have left something.
    await indexArchivedObject(first);
    expect(statements('DELETE')).toHaveLength(3);
  });

  it('writes nothing for a file whose deletion was handled while it was read', async () => {
    const first = upload('1', 'one');
    mocks.onRead.mockImplementationOnce(async () => {
      mocks.files.clear();
      expect(await indexArchivedObject(first)).toEqual({ outcome: 'deleted' });
    });
    await expect(indexArchivedObject(first)).rejects.toThrow('changed');
    expect(statements('INSERT')).toEqual([]);
    expect(await indexArchivedObject(first)).toEqual({ outcome: 'deleted' });
  });

  it('leaves a file to the attempt that is writing it', async () => {
    const first = upload('1', 'one');
    mocks.query.mockImplementationOnce(async () => {
      mocks.files.clear();
      expect(await indexArchivedObject(first)).toEqual({ outcome: 'busy' });
      return [];
    });
    await indexArchivedObject(first);
    expect(await indexArchivedObject(first)).toEqual({ outcome: 'deleted' });
  });

  it('starts no write once another delivery may take over', async () => {
    vi.useFakeTimers({ now: new Date('2027-01-01T21:00:00Z') });
    try {
      const first = upload('1', 'some words '.repeat(500_000));
      mocks.query.mockImplementationOnce(async () => {
        vi.advanceTimersByTime(11 * 60 * 1000);
        return [];
      });
      await expect(indexArchivedObject(first)).rejects.toThrow('Out of time');
      expect(statements('INSERT')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores a file as old as the table keeps, but ends its attempt', async () => {
    const first = upload('1', 'one');
    expect(
      await indexArchivedObject({ ...first, time: new Date('2026-01-01') }),
    ).toEqual({ outcome: 'ignored' });
    mocks.query.mockRejectedValueOnce(new Error('unavailable'));
    await expect(indexArchivedObject(first)).rejects.toThrow();
    const [job] = mocks.erase.mock.calls;
    mocks.erase.mockClear();
    const old = { ...first, time: new Date('2026-01-01') };
    expect(await indexArchivedObject(old)).toEqual({ outcome: 'deleted' });
    expect(mocks.erase.mock.calls).toEqual([job]);
    expect(await indexArchivedObject(old)).toEqual({ outcome: 'ignored' });
  });

  it('deletes newer passages when an expired copy replaces the file', async () => {
    await indexArchivedObject(upload('1', 'one', 'recent'));
    const old = { ...upload('2', 'one'), time: new Date('2026-01-01') };
    expect(await indexArchivedObject(old)).toEqual({ outcome: 'deleted' });
    expect(statements('DELETE')).toHaveLength(1);
    expect(await indexArchivedObject(old)).toEqual({ outcome: 'ignored' });
  });

  it('deletes nothing for a file whose passages have all expired', async () => {
    vi.useFakeTimers({ now: new Date('2027-01-02T00:00:00Z') });
    try {
      const first = upload('1', 'one');
      await indexArchivedObject(first);
      mocks.files.clear();
      vi.setSystemTime(new Date('2027-04-03T00:00:00Z'));
      expect(await indexArchivedObject(first)).toEqual({ outcome: 'ignored' });
      expect(statements('DELETE')).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not clean up under an attempt that began since it looked', async () => {
    const first = upload('1', 'one');
    mocks.files.clear();
    const live = {
      latest: 0,
      generation: '1',
      revision: 1,
      rows: 1,
      digest: '',
      attempt: { id: 'a', jobs: 1, until: Date.now() + 60_000 },
    };
    const open = vi.spyOn(mocks.files, 'get').mockImplementationOnce(() => {
      mocks.docs.set(fileKey, live);
      return undefined;
    });
    await expect(indexArchivedObject(first)).rejects.toThrow('Another');
    open.mockRestore();
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.docs.get(fileKey)).toEqual(live);
  });

  it('erases each write from the job history, also when it fails', async () => {
    await indexArchivedObject(upload('1', 'one'));
    expect(mocks.erase).toHaveBeenCalledOnce();
    mocks.erase.mockRejectedValueOnce(new Error('unavailable'));
    const second = upload('2', 'one', 'two');
    await expect(indexArchivedObject(second)).rejects.toThrow();
    const job = mocks.erase.mock.calls[1];
    await indexArchivedObject(second);
    expect(mocks.erase.mock.calls[2]).toEqual(job);
  });

  it('never dates a passage after the file', async () => {
    const object = upload('1', 'x');
    mocks.files.set(uri, {
      version: '1',
      text: `${JSON.stringify({ type: 'user', timestamp: '2030-01-01T00:00:00Z', message: { role: 'user', content: 'x' } })}\n`,
    });
    await indexArchivedObject(object);
    expect(JSON.parse(statements('INSERT')[0].parameters.rows)[0].at).toBe(
      '2027-01-01T20:00:00.000Z',
    );
  });
});
