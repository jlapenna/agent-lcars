import {
  type GithubAnchorProjection,
  MemoryStore,
} from '@agent-lcars/orchestrator';
import type { CliSessionDoc } from '@agent-lcars/telemetry';
import { describe, expect, it, vi } from 'vitest';

import {
  enrichGithubAnchorProjections,
  refreshGithubAnchorProjection,
} from './github-anchor-refresh';
import { aggregateSessionSpend } from './session-spend';

const anchor = { repo: 'jlapenna/agent-lcars', issue: 42 } as const;
const projection = (title = 'Refresh the anchor'): GithubAnchorProjection => ({
  anchor,
  kind: 'pr',
  state: 'open',
  title,
  body: 'Exact webhook refresh only.',
  url: `https://github.com/${anchor.repo}/issues/${anchor.issue}`,
  author: 'jlapenna',
  labels: [],
  assigneeLogins: [],
  sourceUpdatedAt: '2026-08-30T12:00:00.000Z',
  observedAt: '2026-08-30T12:00:01.000Z',
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

describe('refreshGithubAnchorProjection', () => {
  it.each([
    { headRefName: 'changed', headRepository: { nameWithOwner: anchor.repo } },
    {
      headRefOid: 'b'.repeat(40),
      headRepository: { nameWithOwner: anchor.repo },
    },
    { headRefOid: 'b'.repeat(40), headRefName: 'changed' },
  ])(
    'never combines a partial new head observation with previous head context: %j',
    async (detail) => {
      const [result] = await enrichGithubAnchorProjections(
        anchor.repo,
        [
          {
            ...projection(),
            headSha: 'a'.repeat(40),
            headRefName: 'previous',
            headRepository: anchor.repo,
          },
        ],
        { graphql: vi.fn().mockResolvedValue({ repository: { i42: detail } }) },
      );
      expect(result.headSha).toBeUndefined();
    },
  );
  it('persists GitHub creation and head facts through the projection schema/store boundary', async () => {
    const store = new MemoryStore();
    const graphql = vi.fn().mockResolvedValue({
      repository: {
        i42: {
          createdAt: '2026-08-30T11:00:00.000Z',
          headRefName: 'fix/42',
          headRefOid: 'a'.repeat(40),
          headRepository: { nameWithOwner: 'jlapenna/agent-lcars' },
        },
      },
    });
    await refreshGithubAnchorProjection(
      {
        store,
        load: async () => {
          const [enriched] = await enrichGithubAnchorProjections(
            anchor.repo,
            [projection()],
            { graphql },
          );
          return enriched!;
        },
      },
      anchor,
    );
    expect(await store.readGithubAnchorProjection(anchor)).toMatchObject({
      createdAt: '2026-08-30T11:00:00.000Z',
      headRefName: 'fix/42',
      headSha: 'a'.repeat(40),
      headRepository: 'jlapenna/agent-lcars',
    });
    expect(graphql).toHaveBeenCalledWith(
      expect.stringContaining(
        'createdAt headRefName headRefOid headRepository { nameWithOwner }',
      ),
      expect.anything(),
    );
  });

  it('enriches an issue refresh with its latest comment', async () => {
    const issue: GithubAnchorProjection = {
      ...projection(),
      kind: 'issue',
    };
    const graphql = vi.fn().mockResolvedValue({
      repository: {
        i42: {
          body: 'The current issue body.',
          comments: {
            nodes: [
              {
                body: 'The current comment.',
                url: 'https://github.com/jlapenna/agent-lcars/issues/42#issuecomment-42',
                createdAt: '2026-08-31T12:00:00.000Z',
                updatedAt: '2026-08-31T12:01:00.000Z',
                author: { __typename: 'Bot', login: 'agent-lcars' },
              },
            ],
          },
        },
      },
    });

    const [enriched] = await enrichGithubAnchorProjections(
      anchor.repo,
      [issue],
      { graphql },
    );

    expect(enriched).toMatchObject({
      body: 'The current issue body.',
      lastComment: {
        body: 'The current comment.',
        author: 'agent-lcars[bot]',
        createdAt: '2026-08-31T12:00:00.000Z',
      },
    });
    expect(graphql).toHaveBeenCalledWith(
      expect.stringContaining(
        '... on Issue { body comments(last: 1) { nodes { body url createdAt updatedAt author { __typename login } } } }',
      ),
      { owner: 'jlapenna', name: 'agent-lcars' },
    );
  });

  it('omits lastComment.author cleanly when a GraphQL comment author is null (ghost/deleted account)', async () => {
    const issue: GithubAnchorProjection = {
      ...projection(),
      kind: 'issue',
    };
    const graphql = vi.fn().mockResolvedValue({
      repository: {
        i42: {
          body: 'Issue body',
          comments: {
            nodes: [
              {
                body: 'Ghost comment',
                url: 'https://github.com/jlapenna/agent-lcars/issues/42#issuecomment-43',
                createdAt: '2026-08-31T12:05:00.000Z',
                author: null,
              },
            ],
          },
        },
      },
    });

    const [enriched] = await enrichGithubAnchorProjections(
      anchor.repo,
      [issue],
      { graphql },
    );
    expect(enriched?.lastComment).toEqual({
      body: 'Ghost comment',
      url: 'https://github.com/jlapenna/agent-lcars/issues/42#issuecomment-43',
      createdAt: '2026-08-31T12:05:00.000Z',
    });
  });

  it('uses partial GraphQL data when GitHub forbids one check-run node (sprinkles#5628)', async () => {
    const partial = {
      repository: {
        i42: {
          body: 'PR body',
          isDraft: false,
          mergeStateStatus: 'BLOCKED',
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    contexts: {
                      totalCount: 2,
                      nodes: [
                        {
                          name: 'Verify',
                          status: 'COMPLETED',
                          conclusion: 'FAILURE',
                          detailsUrl:
                            'https://github.com/jlapenna/agent-lcars/runs/1',
                        },
                        null,
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      },
    };
    const graphql = vi.fn().mockRejectedValue(
      Object.assign(new Error('Resource not accessible by integration'), {
        name: 'GraphqlResponseError',
        data: partial,
        errors: [
          {
            type: 'FORBIDDEN',
            message: 'Resource not accessible by integration',
          },
        ],
      }),
    );

    const [enriched] = await enrichGithubAnchorProjections(
      anchor.repo,
      [projection()],
      { graphql },
    );

    expect(enriched).toMatchObject({
      body: 'PR body',
      mergeableState: 'blocked',
      checkRuns: [{ name: 'Verify', conclusion: 'failure' }],
    });
  });

  it('still throws when a GraphQL failure carries no repository data', async () => {
    const graphql = vi.fn().mockRejectedValue(
      Object.assign(new Error('Could not resolve to a Repository'), {
        data: { repository: null },
        errors: [{ type: 'NOT_FOUND', message: 'Could not resolve' }],
      }),
    );

    await expect(
      enrichGithubAnchorProjections(anchor.repo, [projection()], { graphql }),
    ).rejects.toThrow('Could not resolve to a Repository');
  });

  it('turns a non-delete exact-load 404 into a fenced tombstone', async () => {
    const store = new MemoryStore();
    const generation = await store.beginGithubAnchorProjectionRefresh(anchor);
    await store.applyGithubAnchorProjectionRefresh({
      anchor,
      generation,
      projection: projection(),
    });

    await expect(
      refreshGithubAnchorProjection(
        {
          store,
          load: async () =>
            Promise.reject(
              Object.assign(new Error('Not Found'), { status: 404 }),
            ),
        },
        anchor,
      ),
    ).resolves.toBeUndefined();
    await expect(
      store.readGithubAnchorProjection(anchor),
    ).resolves.toBeUndefined();
  });

  it('keeps a newer exact refresh over an older in-flight result', async () => {
    const store = new MemoryStore();
    const older = deferred<GithubAnchorProjection>();
    let calls = 0;
    const first = refreshGithubAnchorProjection(
      {
        store,
        load: () =>
          ++calls === 1
            ? older.promise
            : Promise.resolve(projection('current')),
      },
      anchor,
    );
    await Promise.resolve();
    await refreshGithubAnchorProjection(
      { store, load: async () => projection('current') },
      anchor,
    );
    older.resolve(projection('stale'));

    // The loser now returns undefined instead of re-loading to rewrite the
    // value the winner already wrote (#1762); what matters is that the
    // stored projection is the newer one, asserted below.
    await expect(first).resolves.toBeUndefined();
    await expect(
      store.readGithubAnchorProjection(anchor),
    ).resolves.toMatchObject({
      title: 'current',
    });
  });

  it('stops without retrying when a newer refresh supersedes its fence', async () => {
    const store = new MemoryStore();
    let applyCalls = 0;
    store.applyGithubAnchorProjectionRefresh = async () => {
      applyCalls++;
      return false;
    };
    const beginGithubAnchorProjectionRefresh =
      store.beginGithubAnchorProjectionRefresh.bind(store);
    let beginCalls = 0;
    store.beginGithubAnchorProjectionRefresh = async (input) => {
      beginCalls++;
      return beginGithubAnchorProjectionRefresh(input);
    };
    let loadCalls = 0;

    // Losing the fence means some racer called `begin` after this attempt
    // did, so its exact read is strictly fresher than anything this one
    // could produce. Re-`begin`ing to retry would invalidate that racer --
    // which is what turned a burst of deliveries for one anchor into
    // mutual starvation (#1762).
    await expect(
      refreshGithubAnchorProjection(
        {
          store,
          load: async () => {
            loadCalls++;
            return projection('current');
          },
        },
        anchor,
      ),
    ).resolves.toBeUndefined();

    expect(applyCalls).toBe(1);
    expect(beginCalls).toBe(1);
    expect(loadCalls).toBe(1);
  });

  it('still propagates a failing exact load rather than swallowing it', async () => {
    const store = new MemoryStore();

    await expect(
      refreshGithubAnchorProjection(
        {
          store,
          load: async () => {
            throw Object.assign(new Error('GitHub is down'), { status: 500 });
          },
        },
        anchor,
      ),
    ).rejects.toThrow('GitHub is down');
  });
});

describe('merge evidence enrichment', () => {
  it.each([null, '2026-08-30T12:00:00.000Z'])(
    'stores mergedAt %s and clears stale evidence with explicit null',
    async (mergedAt) => {
      const graphql = vi.fn().mockResolvedValue({
        repository: {
          i42: { mergedAt, mergeCommit: { oid: 'c'.repeat(40) } },
        },
      });
      const [result] = await enrichGithubAnchorProjections(
        anchor.repo,
        [{ ...projection(), mergedAt: '2026-08-29T12:00:00.000Z' }],
        { graphql },
      );
      expect(result?.mergedAt).toBe(mergedAt);
      expect(result?.mergeCommit).toBe(mergedAt ? 'c'.repeat(40) : undefined);
      expect(graphql).toHaveBeenCalledWith(
        expect.stringContaining('mergedAt'),
        expect.anything(),
      );
    },
  );
});

describe('failed nullable merge fields (#2299)', () => {
  const timestamp = '2026-08-30T12:00:00.000Z';
  const session: CliSessionDoc = {
    sessionId: 's',
    source: 'cli',
    agent: 'codex',
    repo: { owner: 'jlapenna', name: 'agent-lcars' },
    liveness: 'ended',
    startedAt: timestamp,
    lastActivityAt: timestamp,
    turns: 1,
    toolCallCounts: {},
    tokens: {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    },
    totalCostUsd: 5,
    deliverables: {
      prNumbers: [42],
      qualifiedPRs: [
        { repo: { owner: 'jlapenna', name: 'agent-lcars' }, number: 42 },
      ],
      commitShas: [],
    },
  };
  it.each(
    [
      ['repository', 'i42', 'mergedAt'],
      ['repository', 'i42'],
      ['repository'],
      [],
      undefined,
    ].map((path) => ({ path })),
  )(
    'does not treat error-null as an unmerged observation for path $path',
    async ({ path }) => {
      const graphql = vi.fn().mockRejectedValue({
        data: { repository: { i42: { mergedAt: null, body: 'Available' } } },
        errors: [{ message: 'Field failed', path }],
      });
      for (const previous of [
        projection(),
        { ...projection(), mergedAt: timestamp },
      ]) {
        const [actual] = await enrichGithubAnchorProjections(
          anchor.repo,
          [{ ...previous, state: 'closed' }],
          { graphql },
        );
        expect(actual?.mergedAt).toBe(previous.mergedAt);
        const spend = aggregateSessionSpend(
          [session],
          new Map(actual ? [['jlapenna/agent-lcars#42', actual]] : []),
        );
        expect(spend.unmergedPRs).toBe(0);
        expect(spend.mergedPRs).toBe(previous.mergedAt ? 1 : 0);
        expect(spend.unknownPRs).toBe(previous.mergedAt ? 0 : 1);
      }
    },
  );
  it.each([{ errors: undefined }, { errors: [] }])(
    'retains merge evidence when a partial failure has no error provenance: $errors',
    async ({ errors }) => {
      const graphql = vi.fn().mockRejectedValue({
        data: { repository: { i42: { mergedAt: null, body: 'Available' } } },
        ...(errors === undefined ? {} : { errors }),
      });
      for (const previous of [
        projection(),
        { ...projection(), mergedAt: timestamp },
      ]) {
        const [actual] = await enrichGithubAnchorProjections(
          anchor.repo,
          [{ ...previous, state: 'closed' }],
          { graphql },
        );
        expect(actual?.body).toBe('Available');
        expect(actual?.mergedAt).toBe(previous.mergedAt);
        const spend = aggregateSessionSpend(
          [session],
          new Map(actual ? [['jlapenna/agent-lcars#42', actual]] : []),
        );
        expect(spend.unmergedPRs).toBe(0);
        expect(spend.mergedPRs).toBe(previous.mergedAt ? 1 : 0);
        expect(spend.unknownPRs).toBe(previous.mergedAt ? 0 : 1);
        expect(spend.costPerMergedDeliverableUsd).toBe(
          previous.mergedAt ? 5 : undefined,
        );
      }
    },
  );

  it.each([null, timestamp])(
    'accounts for successfully read mergedAt %s despite unrelated check errors',
    async (mergedAt) => {
      for (const partial of [false, true]) {
        const data = { repository: { i42: { mergedAt } } };
        const graphql = partial
          ? vi.fn().mockRejectedValue({
              data,
              errors: [
                {
                  message: 'Check forbidden',
                  path: ['repository', 'i42', 'commits', 'nodes', 0],
                },
              ],
            })
          : vi.fn().mockResolvedValue(data);
        const [actual] = await enrichGithubAnchorProjections(
          anchor.repo,
          [{ ...projection(), state: 'closed', mergedAt: timestamp }],
          { graphql },
        );
        const spend = aggregateSessionSpend(
          [session],
          new Map(actual ? [['jlapenna/agent-lcars#42', actual]] : []),
        );
        expect(actual?.mergedAt).toBe(mergedAt);
        expect(spend.mergedPRs).toBe(mergedAt ? 1 : 0);
        expect(spend.unmergedPRs).toBe(mergedAt ? 0 : 1);
        expect(spend.unknownPRs).toBe(0);
        expect(spend.costPerMergedDeliverableUsd).toBe(
          mergedAt ? 5 : undefined,
        );
      }
    },
  );
  it('still trusts successful merge evidence despite an unrelated check-run error', async () => {
    const graphql = vi.fn().mockRejectedValue({
      data: { repository: { i42: { mergedAt: timestamp } } },
      errors: [
        {
          message: 'Check forbidden',
          path: ['repository', 'i42', 'commits', 'nodes', 0],
        },
      ],
    });
    const [actual] = await enrichGithubAnchorProjections(
      anchor.repo,
      [projection()],
      { graphql },
    );
    expect(actual?.mergedAt).toBe(timestamp);
  });
});

describe('review policy enrichment', () => {
  it.each([
    [null, 'not-required'],
    ['APPROVED', 'not-required'],
    ['REVIEW_REQUIRED', 'required'],
    ['CHANGES_REQUESTED', 'required'],
    [undefined, 'unknown'],
  ])(
    'records GitHub review decision %s as %s',
    async (reviewDecision, expected) => {
      const graphql = vi.fn().mockResolvedValue({
        repository: {
          i42: {
            reviewDecision,
            autoMergeRequest: { enabledAt: '2026-10-24T00:00:00Z' },
          },
        },
      });
      const [result] = await enrichGithubAnchorProjections(
        anchor.repo,
        [projection()],
        { graphql },
      );
      expect(result?.reviewRequirement).toBe(expected);
      expect(result?.autoMergeEnabled).toBe(true);
      expect(graphql).toHaveBeenCalledWith(
        expect.stringContaining('reviewDecision'),
        expect.anything(),
      );
    },
  );

  it.each(['reviewDecision', 'autoMergeRequest'])(
    'does not hide a review after a partial %s error',
    async (field) => {
      const graphql = vi.fn().mockRejectedValue({
        data: {
          repository: { i42: { reviewDecision: null, autoMergeRequest: null } },
        },
        errors: [
          { message: 'Unavailable', path: ['repository', 'i42', field] },
        ],
      });
      const [result] = await enrichGithubAnchorProjections(
        anchor.repo,
        [
          {
            ...projection(),
            reviewRequirement: 'not-required',
            autoMergeEnabled: true,
          },
        ],
        { graphql },
      );
      expect(result?.reviewRequirement).toBe('unknown');
      expect(result?.autoMergeEnabled).toBe(false);
    },
  );

  it('clears disabled auto-merge on a fresh observation', async () => {
    const graphql = vi.fn().mockResolvedValue({
      repository: { i42: { reviewDecision: null, autoMergeRequest: null } },
    });
    const [result] = await enrichGithubAnchorProjections(
      anchor.repo,
      [{ ...projection(), autoMergeEnabled: true }],
      { graphql },
    );
    expect(result?.autoMergeEnabled).toBe(false);
  });
});
