// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ query: vi.fn(), docs: vi.fn() }));
vi.mock('./bigquery', async (original) => ({
  ...(await original<typeof import('./bigquery')>()),
  runBigQuery: mocks.query,
}));
vi.mock('./work-sessions', async (original) => ({
  ...(await original<typeof import('./work-sessions')>()),
  readSessionDocs: mocks.docs,
}));

import { BigQueryError } from './bigquery';
import { transcriptSearchView } from './console-views';
import { searchTerms, searchTranscripts } from './transcript-search';

const passage = {
  kind: 'error',
  tool: 'Bash',
  at: '2027-01-01T10:00:00Z',
  subagent: false,
  excerpt: 'Unbound finish identity',
};
const entry = (sessionId: string, more: object = {}) => ({
  sessionId,
  source: 'cli',
  host: 'pike',
  agent: 'codex',
  title: sessionId,
  repo: { owner: 'o', name: 'r' },
  startedAt: '2027-01-01T09:00:00.000Z',
  lastActivityAt: '2027-01-01T10:00:00.000Z',
  liveness: 'ended',
  turns: 1,
  deliverables: { prNumbers: [] },
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  ...more,
});

beforeEach(() => {
  vi.resetAllMocks();
  mocks.query.mockResolvedValue([]);
});

describe('searchTerms', () => {
  it.each([
    ['Why did the builds fail?', ['build', 'fail'], []],
    [
      'failed "No space left" failing',
      ['no', 'space', 'left', 'fail'],
      ['no space left'],
    ],
    ['what is this', ['what', 'this', 'is'], []],
    ['"接続失敗"', ['接続失敗'], ['接続失敗']],
    ['x|y) OR (.*', ['x', 'y', 'or'], []],
  ])('reads %s', (q, words, phrases) => {
    const terms = searchTerms(q);
    expect(terms?.words.toSorted()).toEqual(words.toSorted());
    expect(terms?.phrases).toEqual(phrases);
  });

  it('finds nothing to look for in punctuation', () => {
    expect(searchTerms('"=>" ...')).toBeUndefined();
  });
});

describe('searchTranscripts', () => {
  it('passes every filter as a parameter', async () => {
    await searchTranscripts({
      q: 'timeout',
      days: 7,
      agent: "x' OR 1=1",
      host: 'pike',
      kind: 'output',
      tool: 'Bash',
    });
    const [{ sql, parameters }] = mocks.query.mock.lastCall ?? [];
    expect(parameters).toMatchObject({
      agent: "x' OR 1=1",
      host: 'pike',
      kind: 'output',
      tool: 'Bash',
    });
    expect(sql).not.toContain('1=1');
  });

  it('looks for words of any script', async () => {
    await searchTranscripts({ q: '接続 timeout', days: 7 });
    const [{ parameters }] = mocks.query.mock.lastCall ?? [];
    expect(parameters.pattern).toBe('(?i)(timeout|接続)');
  });

  it('ranks only the sessions of the chosen source', async () => {
    await searchTranscripts({ q: 'timeout', days: 7, source: 'cli' });
    expect(mocks.query.mock.lastCall?.[0].sql).toContain(
      "STARTS_WITH(file, 'hosts/')",
    );
  });

  it('leaves out injected text unless asked, and knows the runners', async () => {
    await searchTranscripts({ q: 'timeout', days: 7, host: 'runner' });
    const [{ sql, parameters }] = mocks.query.mock.lastCall ?? [];
    expect(sql).toContain("kind != 'injected'");
    expect(sql).toContain("STARTS_WITH(file, 'runs/')");
    expect(parameters).not.toHaveProperty('host');
  });
});

describe('transcriptSearchView', () => {
  const search = { q: 'finish identity', days: 30, limit: 10 };

  it('joins matches to their sessions, in order', async () => {
    mocks.query.mockResolvedValue(
      ['s2', 'gone', 's1', 'deleted', 'other'].map((id) => [
        id,
        JSON.stringify([passage]),
      ]),
    );
    mocks.docs.mockResolvedValue([
      entry('s1'),
      entry('s2'),
      entry('deleted', { transcriptArchive: { status: 'deleted' } }),
      entry('other', { repo: { owner: 'o', name: 'other' } }),
    ]);
    const { data, warnings } = await transcriptSearchView({
      ...search,
      repo: 'O/r',
    });
    expect(data).toEqual({
      sessions: ['s2', 's1'].map((sessionId) => ({
        sessionId,
        title: sessionId,
        lastActivityAt: '2027-01-01T10:00:00.000Z',
        agent: 'codex',
        source: 'cli',
        host: 'pike',
        repo: { owner: 'o', name: 'r' },
        passages: [passage],
      })),
    });
    expect(warnings).toHaveLength(1);
  });

  it('tells an unreadable index from an empty answer', async () => {
    mocks.docs.mockResolvedValue([]);
    expect((await transcriptSearchView(search)).data).toEqual({ sessions: [] });
    mocks.query.mockRejectedValueOnce(new BigQueryError('notFound'));
    await expect(transcriptSearchView(search)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    mocks.query.mockRejectedValueOnce(
      new BigQueryError('bytesBilledLimitExceeded'),
    );
    await expect(transcriptSearchView(search)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    mocks.query.mockResolvedValueOnce([['s1', JSON.stringify([passage])]]);
    mocks.docs.mockRejectedValueOnce(new Error('deadline exceeded'));
    await expect(transcriptSearchView(search)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    await expect(
      transcriptSearchView({ ...search, q: '???' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});
