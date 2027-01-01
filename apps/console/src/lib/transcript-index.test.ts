// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
  files: new Map<string, { version: string; text: string }>(),
  query: vi.fn(),
}));
vi.mock('./bigquery', () => ({ runBigQuery: mocks.query }));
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
        where: (field: string, _op: string, value: unknown) => ({
          get: async () => ({
            docs: [...mocks.docs]
              .filter(([, doc]) => doc[field] === value)
              .map(([id]) => ({ ref: ref(id) })),
          }),
        }),
      };
    }
    async runTransaction(run: (tx: unknown) => Promise<void>) {
      await run({
        get: (ref: { get: () => unknown }) => ref.get(),
        set: (ref: { id: string }, data: Record<string, unknown>) =>
          mocks.docs.set(ref.id, data),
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
  ) => ({
    chunk: Buffer.from(mocks.files.get(uri)?.text ?? '').subarray(startOffset),
    eof: true,
  }),
}));

import { deleteSessionPassages, indexArchivedObject } from './transcript-index';

const session = '3a3a2074-bcd9-44a9-a692-292f19b60d7e';
const name = `hosts/pike/claude-code/${session}/${session}.jsonl`;
const uri = `gs://archive/${name}`;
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
      { parameters: { session, file: name, revision: 1 } },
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
      { parameters: { session, file: name, revision: 2 } },
    ]);
    expect(await indexArchivedObject(replaced)).toEqual({ outcome: 'current' });
  });

  it('removes what a failed first attempt wrote, which a later file may not hold', async () => {
    // The rows may be in place although the answer was lost.
    mocks.query.mockRejectedValueOnce(new Error('timeout'));
    await expect(indexArchivedObject(upload('1', 'key abc'))).rejects.toThrow();
    await indexArchivedObject(upload('2', 'key [removed]'));
    expect(inserted().at(-1)).toEqual([2, 'key [removed]']);
    expect(statements('DELETE')).toMatchObject([
      { parameters: { session, file: name, revision: 1 } },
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

  it('takes passages out again when the session is deleted meanwhile', async () => {
    const first = upload('1', 'one');
    mocks.query.mockImplementationOnce(async () => {
      mocks.files.clear();
      return [];
    });
    expect(await indexArchivedObject(first)).toEqual({ outcome: 'deleted' });
    expect(statements('DELETE')).toMatchObject([
      { parameters: { session, file: name, revision: 1 } },
    ]);
    expect(mocks.docs.size).toBe(0);
  });

  it('takes them out when the deletion also cleared what it remembered', async () => {
    const first = upload('1', 'one');
    mocks.query.mockImplementationOnce(async () => {
      mocks.files.clear();
      mocks.docs.clear();
      return [];
    });
    await expect(indexArchivedObject(first)).rejects.toThrow('Another');
    expect(statements('DELETE')).toHaveLength(1);
    expect(await indexArchivedObject(first)).toEqual({ outcome: 'superseded' });
  });

  it('repeats a clean-up that failed', async () => {
    const first = upload('1', 'one');
    mocks.query.mockImplementation(async ({ sql }) => {
      mocks.files.clear();
      if (sql.startsWith('DELETE')) throw new Error('unavailable');
      return [];
    });
    await expect(indexArchivedObject(first)).rejects.toThrow();
    mocks.query.mockReset().mockResolvedValue([]);
    expect(await indexArchivedObject(first)).toEqual({ outcome: 'deleted' });
    expect(statements('DELETE')).toHaveLength(1);
    expect(mocks.docs.size).toBe(0);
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

describe('deleteSessionPassages', () => {
  it('deletes a session and what is remembered of its files', async () => {
    await indexArchivedObject(upload('1', 'one'));
    await deleteSessionPassages(session);
    expect(statements('DELETE')[0].parameters).toEqual({ session });
    expect(mocks.docs.size).toBe(0);
  });

  it('deletes one subagent and keeps its parent', async () => {
    await indexArchivedObject(upload('1', 'one'));
    await deleteSessionPassages(`${session}--subagent--a1`);
    expect(statements('DELETE')[0].parameters).toEqual({
      session,
      child: 'a1',
    });
    expect(mocks.docs.size).toBe(1);
  });
});
