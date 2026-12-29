import { Readable } from 'node:stream';

import { Firestore, Timestamp } from '@google-cloud/firestore';
import { FakeFirestore } from 'firestore-jest-mock';
import { mockWhere } from 'firestore-jest-mock/mocks/firestore';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CliSessionDoc, IssueAgentSessionDoc } from '../lib/types';
import {
  getSessionDoc,
  getSessionDocsByIds,
  listSessionDocs,
  listSessionDocsByRunIds,
  SESSIONS_COLLECTION,
} from './store';

const cliSession: CliSessionDoc = {
  sessionId: 'cli-session-1',
  source: 'cli',
  agent: 'codex',
  liveness: 'live',
  startedAt: '2026-07-12T00:00:00.000Z',
  lastActivityAt: '2026-07-12T00:05:00.000Z',
  expireAt: '2026-08-11T00:05:00.000Z',
  turns: 4,
  toolCallCounts: { Read: 2 },
  tokens: {
    inputTokens: 100,
    outputTokens: 50,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
  },
  host: 'joes-workstation',
  branch: 'feat/agent-lcars-cli-sessions',
  deliverables: { prNumbers: [], commitShas: [] },
};

const issueAgentSession: IssueAgentSessionDoc = {
  sessionId: 'runner-session-1',
  source: 'issue-agent',
  agent: 'claude-code',
  repo: { owner: 'jlapenna', name: 'agent-lcars' },
  liveness: 'ended',
  startedAt: '2026-07-11T00:00:00.000Z',
  lastActivityAt: '2026-07-11T00:30:00.000Z',
  expireAt: '2026-08-10T00:30:00.000Z',
  turns: 12,
  toolCallCounts: {},
  tokens: {
    inputTokens: 1000,
    outputTokens: 500,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
  },
  issueNumber: 2541,
  deliverables: { prNumbers: [2579], commitShas: [] },
};

/** Query-boundary double: the production reader must not request an
 * all-document snapshot. Single-document tests retain FakeFirestore below. */
function streamingFirestore(
  collections: Record<string, Record<string, unknown>[]>,
  failure?: Error,
): Firestore {
  const records = collections[SESSIONS_COLLECTION] ?? [];
  const query = {
    where: (...args: unknown[]) => {
      mockWhere(...args);
      return query;
    },
    get: () => {
      throw new Error('All-document snapshots are forbidden for session lists');
    },
    stream: () =>
      Readable.from(
        (async function* () {
          for (const record of records) yield { data: () => record };
          if (failure !== undefined) throw failure;
        })(),
      ),
  };
  return { collection: () => query } as unknown as Firestore;
}

describe('listSessionDocsByRunIds', () => {
  afterEach(() => vi.clearAllMocks());

  it('reads only the named runs, in chunks of 30 distinct ids', async () => {
    const firestore = streamingFirestore({
      [SESSIONS_COLLECTION]: [{ ...issueAgentSession, runId: 'r1' }],
    });
    const runIds = Array.from({ length: 31 }, (_, i) => `r${i}`);

    const docs = await listSessionDocsByRunIds(firestore, [...runIds, 'r0']);

    expect(mockWhere).toHaveBeenCalledTimes(2);
    expect(mockWhere).toHaveBeenNthCalledWith(
      1,
      'runId',
      'in',
      runIds.slice(0, 30),
    );
    expect(mockWhere).toHaveBeenNthCalledWith(2, 'runId', 'in', ['r30']);
    // The double returns its records for each chunk's stream.
    expect(docs.map((doc) => doc.sessionId)).toEqual([
      'runner-session-1',
      'runner-session-1',
    ]);
  });

  it('issues no query when there are no runs', async () => {
    const firestore = streamingFirestore({ [SESSIONS_COLLECTION]: [] });

    expect(await listSessionDocsByRunIds(firestore, [])).toEqual([]);
    expect(mockWhere).not.toHaveBeenCalled();
  });
});

describe('listSessionDocs', () => {
  afterEach(() => vi.clearAllMocks());

  it('returns every doc in the sessions collection, source-agnostic, newest activity first', async () => {
    const firestore = streamingFirestore({
      [SESSIONS_COLLECTION]: [
        { id: issueAgentSession.sessionId, ...issueAgentSession },
        { id: cliSession.sessionId, ...cliSession },
      ],
    }) as unknown as Firestore;

    const docs = await listSessionDocs(firestore);

    expect(docs).toHaveLength(2);
    expect(docs.map((doc) => doc.sessionId)).toEqual([
      'cli-session-1',
      'runner-session-1',
    ]);
  });

  it('applies activeSince as a widened lastActivityAt range filter', async () => {
    // FakeFirestore records but does not evaluate query filters, so this
    // asserts the query shape; the instant filter below is applied locally.
    const firestore = streamingFirestore({
      [SESSIONS_COLLECTION]: [
        { id: cliSession.sessionId, ...cliSession },
        { id: issueAgentSession.sessionId, ...issueAgentSession },
      ],
    }) as unknown as Firestore;

    await listSessionDocs(firestore, {
      activeSince: '2026-07-11T12:00:00.000Z',
    });

    expect(mockWhere).toHaveBeenCalledWith(
      'lastActivityAt',
      '>=',
      '2026-07-11T12:00:00.',
    );
  });

  it('bounds the range at the normalized second when activeSince carries an offset', async () => {
    // The range is a string comparison, so a cutoff in another zone has to be
    // normalized and widened before Firestore sorts it against UTC-stored
    // activity times of differing fractional precision.
    const firestore = streamingFirestore({
      [SESSIONS_COLLECTION]: [{ id: cliSession.sessionId, ...cliSession }],
    }) as unknown as Firestore;

    await listSessionDocs(firestore, {
      activeSince: '2026-07-11T14:00:00+02:00',
    });

    expect(mockWhere).toHaveBeenCalledWith(
      'lastActivityAt',
      '>=',
      '2026-07-11T12:00:00.',
    );
  });

  it('filters a whole-second doc that sorts inside the string range but predates the instant cutoff', async () => {
    // BackfillSessionSpend excludes this doc by instant; the reader must not
    // include it in an indexed total whose coverage the dry run certified.
    const firestore = streamingFirestore({
      [SESSIONS_COLLECTION]: [
        {
          id: 'whole-second-before',
          ...cliSession,
          lastActivityAt: '2026-07-12T00:05:00Z',
        },
        {
          id: 'after-cutoff',
          ...cliSession,
          lastActivityAt: '2026-07-12T00:05:01.000Z',
        },
      ],
    }) as unknown as Firestore;

    const docs = await listSessionDocs(firestore, {
      activeSince: '2026-07-12T00:05:00.500Z',
      exhaustive: true,
    });

    expect(docs.map((doc) => doc.lastActivityAt)).toEqual([
      '2026-07-12T00:05:01.000Z',
    ]);
  });

  it('includes a whole-second doc exactly on a whole-second cutoff', async () => {
    const firestore = streamingFirestore({
      [SESSIONS_COLLECTION]: [
        {
          id: 'whole-second-boundary',
          ...cliSession,
          lastActivityAt: '2026-07-12T00:05:00Z',
        },
      ],
    }) as unknown as Firestore;

    const docs = await listSessionDocs(firestore, {
      activeSince: '2026-07-12T00:05:00Z',
      exhaustive: true,
    });

    expect(docs).toHaveLength(1);
  });

  it('does not filter when no activeSince is given', async () => {
    const firestore = streamingFirestore({
      [SESSIONS_COLLECTION]: [{ id: cliSession.sessionId, ...cliSession }],
    }) as unknown as Firestore;

    await listSessionDocs(firestore);

    expect(mockWhere).not.toHaveBeenCalled();
  });

  it('returns an empty list when the collection has no docs', async () => {
    const firestore = streamingFirestore({
      [SESSIONS_COLLECTION]: [],
    }) as unknown as Firestore;

    expect(await listSessionDocs(firestore)).toEqual([]);
  });

  it('converts a stored expireAt Timestamp back into an ISO string', async () => {
    const expireAt = Timestamp.fromDate(new Date('2026-08-11T00:05:00.000Z'));
    const firestore = streamingFirestore({
      [SESSIONS_COLLECTION]: [
        { id: cliSession.sessionId, ...cliSession, expireAt },
      ],
    }) as unknown as Firestore;

    const [doc] = await listSessionDocs(firestore);

    expect(doc.expireAt).toBe('2026-08-11T00:05:00.000Z');
  });

  it('leaves a legacy doc missing expireAt as-is rather than throwing', async () => {
    const { expireAt: _expireAt, ...legacyDoc } = cliSession;
    const firestore = streamingFirestore({
      [SESSIONS_COLLECTION]: [{ id: legacyDoc.sessionId, ...legacyDoc }],
    }) as unknown as Firestore;

    const [doc] = await listSessionDocs(firestore);

    expect(doc.expireAt).toBeUndefined();
  });

  it('rejects retired persisted compatibility shapes at the Firestore reader boundary', async () => {
    const { agent: _agent, ...missingAgent } = cliSession;
    const firestore = streamingFirestore({
      [SESSIONS_COLLECTION]: [{ id: missingAgent.sessionId, ...missingAgent }],
    }) as unknown as Firestore;

    await expect(listSessionDocs(firestore)).rejects.toThrow('explicit agent');
  });

  it('applies source as an equality filter', async () => {
    const firestore = streamingFirestore({
      [SESSIONS_COLLECTION]: [
        { id: cliSession.sessionId, ...cliSession },
        { id: issueAgentSession.sessionId, ...issueAgentSession },
      ],
    }) as unknown as Firestore;

    await listSessionDocs(firestore, { source: 'cli' });

    expect(mockWhere).toHaveBeenCalledWith('source', '==', 'cli');
  });

  it('applies repo as equality filters on the persisted repo map fields', async () => {
    const firestore = streamingFirestore({
      [SESSIONS_COLLECTION]: [
        { id: issueAgentSession.sessionId, ...issueAgentSession },
      ],
    }) as unknown as Firestore;

    await listSessionDocs(firestore, {
      source: 'cli',
      repo: { owner: 'jlapenna', name: 'agent-lcars' },
      activeSince: '2026-07-11T12:00:00.000Z',
    });

    expect(mockWhere).toHaveBeenCalledWith('source', '==', 'cli');
    expect(mockWhere).toHaveBeenCalledWith('repo.owner', '==', 'jlapenna');
    expect(mockWhere).toHaveBeenCalledWith('repo.name', '==', 'agent-lcars');
  });

  it('applies issueNumber as an equality filter', async () => {
    const firestore = streamingFirestore({
      [SESSIONS_COLLECTION]: [
        { id: issueAgentSession.sessionId, ...issueAgentSession },
      ],
    }) as unknown as Firestore;

    await listSessionDocs(firestore, { issueNumber: 2541 });

    expect(mockWhere).toHaveBeenCalledWith('issueNumber', '==', 2541);
  });

  it('applies intentId as an equality filter', async () => {
    const firestore = streamingFirestore({
      [SESSIONS_COLLECTION]: [
        { id: issueAgentSession.sessionId, ...issueAgentSession },
      ],
    }) as unknown as Firestore;

    await listSessionDocs(firestore, { intentId: 'work:01ABC/r1' });

    expect(mockWhere).toHaveBeenCalledWith('intentId', '==', 'work:01ABC/r1');
  });

  it('composes activeSince, source, and issueNumber filters together', async () => {
    const firestore = streamingFirestore({
      [SESSIONS_COLLECTION]: [
        { id: issueAgentSession.sessionId, ...issueAgentSession },
      ],
    }) as unknown as Firestore;

    await listSessionDocs(firestore, {
      activeSince: '2026-07-11T00:00:00.000Z',
      source: 'issue-agent',
      issueNumber: 2541,
    });

    expect(mockWhere).toHaveBeenCalledWith(
      'lastActivityAt',
      '>=',
      '2026-07-11T00:00:00.',
    );
    expect(mockWhere).toHaveBeenCalledWith('source', '==', 'issue-agent');
    expect(mockWhere).toHaveBeenCalledWith('issueNumber', '==', 2541);
  });

  it('defaults to 100 docs and clamps a larger limit to 200', async () => {
    const manyDocs = Array.from({ length: 250 }, (_, i) => ({
      id: `session-${i}`,
      ...cliSession,
      sessionId: `session-${i}`,
      lastActivityAt: new Date(2026, 6, 1, 0, i).toISOString(),
    }));
    const firestore = streamingFirestore({
      [SESSIONS_COLLECTION]: manyDocs,
    }) as unknown as Firestore;

    expect(await listSessionDocs(firestore)).toHaveLength(100);
    expect(await listSessionDocs(firestore, { limit: 1000 })).toHaveLength(200);
    expect(await listSessionDocs(firestore, { limit: 5 })).toHaveLength(5);
  });

  it('retains every streamed archive match beyond 200 in stable activity order', async () => {
    const records = Array.from({ length: 1001 }, (_, index) => ({
      ...cliSession,
      sessionId: `session-${index}`,
      lastActivityAt: new Date(
        Date.parse(cliSession.lastActivityAt) + Math.floor(index / 2) * 1000,
      ).toISOString(),
    }));
    const docs = await listSessionDocs(
      streamingFirestore({ [SESSIONS_COLLECTION]: records }),
      { activeSince: cliSession.lastActivityAt, exhaustive: true, limit: 5 },
    );
    expect(docs).toHaveLength(1001);
    expect(new Set(docs.map((doc) => doc.sessionId)).size).toBe(1001);
    expect(docs.slice(0, 3).map((doc) => doc.sessionId)).toEqual([
      'session-1000',
      'session-998',
      'session-999',
    ]);
    expect(docs.at(-1)?.sessionId).toBe('session-1');
  });

  it('streams a large unordered match set into the bounded newest page', async () => {
    const records = Array.from({ length: 1001 }, (_, i) => ({
      id: `session-${i}`,
      ...cliSession,
      sessionId: `session-${i}`,
      lastActivityAt: new Date(
        Date.parse(cliSession.lastActivityAt) + i * 1000,
      ).toISOString(),
    }));
    const docs = await listSessionDocs(
      streamingFirestore({
        [SESSIONS_COLLECTION]: [
          ...records.filter((_, index) => index % 2 === 0).reverse(),
          ...records.filter((_, index) => index % 2 !== 0),
        ],
      }),
      { limit: 5 },
    );
    expect(docs.map((doc) => doc.sessionId)).toEqual([
      'session-1000',
      'session-999',
      'session-998',
      'session-997',
      'session-996',
    ]);
  });

  it('preserves query ordering across equal activity clocks at the cutoff', async () => {
    const records = ['first', 'second', 'third'].map((sessionId) => ({
      ...cliSession,
      sessionId,
    }));
    const docs = await listSessionDocs(
      streamingFirestore({ [SESSIONS_COLLECTION]: records }),
      { limit: 2 },
    );
    expect(docs.map((doc) => doc.sessionId)).toEqual(['first', 'second']);
  });

  it('still rejects malformed documents beyond the selected page', async () => {
    const { agent: _agent, ...malformed } = cliSession;
    await expect(
      listSessionDocs(
        streamingFirestore({
          [SESSIONS_COLLECTION]: [
            { ...cliSession },
            {
              ...malformed,
              sessionId: 'older',
              lastActivityAt: '2026-07-01T00:00:00.000Z',
            },
          ],
        }),
        { limit: 1 },
      ),
    ).rejects.toThrow('explicit agent');
  });

  it('rejects a failed stream instead of presenting its partial page as complete', async () => {
    await expect(
      listSessionDocs(
        streamingFirestore(
          {
            [SESSIONS_COLLECTION]: [{ ...cliSession }],
          },
          new Error('stream interrupted'),
        ),
      ),
    ).rejects.toThrow('stream interrupted');
  });
});

describe('getSessionDocsByIds', () => {
  it('reads the docs that exist in one batch and leaves out the rest', async () => {
    const firestore = new FakeFirestore({
      [SESSIONS_COLLECTION]: [{ id: cliSession.sessionId, ...cliSession }],
    }) as unknown as Firestore;

    const docs = await getSessionDocsByIds(firestore, [
      cliSession.sessionId,
      'missing-session',
    ]);

    expect(docs.map((doc) => doc.sessionId)).toEqual([cliSession.sessionId]);
    expect(await getSessionDocsByIds(firestore, [])).toEqual([]);
  });
});

describe('getSessionDoc', () => {
  afterEach(() => vi.clearAllMocks());

  it('returns the doc when it exists', async () => {
    const firestore = new FakeFirestore({
      [SESSIONS_COLLECTION]: [{ id: cliSession.sessionId, ...cliSession }],
    }) as unknown as Firestore;

    const doc = await getSessionDoc(firestore, cliSession.sessionId);

    expect(doc?.sessionId).toBe(cliSession.sessionId);
  });

  it('returns undefined when the doc does not exist', async () => {
    const firestore = new FakeFirestore({
      [SESSIONS_COLLECTION]: [],
    }) as unknown as Firestore;

    expect(await getSessionDoc(firestore, 'missing-session')).toBeUndefined();
  });

  it('ignores a doc that names another session', async () => {
    const firestore = new FakeFirestore({
      [SESSIONS_COLLECTION]: [{ id: 'requested', ...cliSession }],
    }) as unknown as Firestore;

    expect(await getSessionDoc(firestore, 'requested')).toBeUndefined();
    expect(await getSessionDocsByIds(firestore, ['requested'])).toEqual([]);
  });

  it('converts a stored expireAt Timestamp back into an ISO string', async () => {
    const expireAt = Timestamp.fromDate(new Date('2026-08-11T00:05:00.000Z'));
    const firestore = new FakeFirestore({
      [SESSIONS_COLLECTION]: [
        { id: cliSession.sessionId, ...cliSession, expireAt },
      ],
    }) as unknown as Firestore;

    const doc = await getSessionDoc(firestore, cliSession.sessionId);

    expect(doc?.expireAt).toBe('2026-08-11T00:05:00.000Z');
  });

  it('rejects an issue-agent doc without its required repository', async () => {
    const { repo: _repo, ...missingRepo } = issueAgentSession;
    const firestore = new FakeFirestore({
      [SESSIONS_COLLECTION]: [{ id: missingRepo.sessionId, ...missingRepo }],
    }) as unknown as Firestore;

    await expect(
      getSessionDoc(firestore, missingRepo.sessionId),
    ).rejects.toThrow('canonical GitHub repo');
  });
});
