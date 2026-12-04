import { describe, expect, it, vi } from 'vitest';

import {
  recoverStaleLcarsApproval,
  type StaleApprovalAttempt,
  type StaleApprovalRefresh,
} from './github-stale-review-recovery';

const head = 'a'.repeat(40);
const tip = 'b'.repeat(40);
const stale = 'c'.repeat(40);
const input = {
  repo: 'jlapenna/homelab',
  number: 4201,
  reviewId: 123,
  head,
  base: 'main',
};
const automaticDismissal = 'The merge-base changed after approval.';

function github({
  storedBase = stale,
  mergeBase = tip,
  reason = automaticDismissal,
  moved = false,
  moveDuringRefresh = false,
  keepStale = false,
  loseMutationResponse = false,
} = {}) {
  let stored = storedBase;
  let liveHead = moved ? 'd'.repeat(40) : head;
  const writes: {
    method: string;
    path: string;
    body: unknown;
    auth: string | null;
  }[] = [];
  let attempt: StaleApprovalAttempt | undefined;
  const claim = vi.fn(async (refresh: StaleApprovalRefresh) => {
    if (attempt !== undefined) return false;
    attempt = { ...refresh, refreshed: false };
    return true;
  });
  const recordRefresh = vi.fn(async () => {
    if (attempt !== undefined) attempt.refreshed = true;
  });
  const pull = () => ({
    node_id: 'PR_4201',
    state: 'open',
    draft: false,
    merged: false,
    base: { ref: 'main', sha: stored },
    head: { sha: liveHead, repo: { full_name: input.repo } },
    labels: [],
  });
  const fetchImpl: typeof fetch = async (url, init) => {
    const { pathname: path } = new URL(String(url));
    const method = init?.method ?? 'GET';
    if (path === '/graphql') {
      const body = JSON.parse(String(init?.body));
      if (String(body.query).includes('updatePullRequest')) {
        writes.push({
          method,
          path,
          body: body.variables,
          auth: new Headers(init?.headers).get('authorization'),
        });
        if (!keepStale) stored = tip;
        if (moveDuringRefresh) liveHead = 'd'.repeat(40);
        if (loseMutationResponse) throw new Error('Lost mutation response');
        return Response.json({
          data: { updatePullRequest: { pullRequest: { id: 'PR_4201' } } },
        });
      }
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              headRefOid: liveHead,
              reviewDecision: 'REVIEW_REQUIRED',
              reviews: {
                nodes: [
                  {
                    databaseId: 123,
                    state: 'DISMISSED',
                    author: {
                      __typename: 'Bot',
                      login: 'agent-lcars-reviewer',
                    },
                    commit: { oid: head },
                  },
                ],
              },
              timelineItems: {
                nodes: [
                  {
                    previousReviewState: 'APPROVED',
                    dismissalMessage: reason,
                    pullRequestCommit: null,
                    review: { databaseId: 123 },
                  },
                ],
              },
            },
          },
        },
      });
    }
    if (path.includes('/compare/')) {
      expect(path).toBe(`/repos/${input.repo}/compare/main...${head}`);
      return Response.json({
        base_commit: { sha: tip },
        merge_base_commit: { sha: mergeBase },
      });
    }
    if (path.endsWith('/pulls/4201') && method === 'GET')
      return Response.json(pull());
    throw new Error(`Unexpected GitHub request ${method} ${path}`);
  };
  return {
    deps: {
      tokens: { tokenFor: async () => 'fleet' },
      recordRefresh,
      readAttempt: async () => attempt,
      claim,
      fetchImpl,
    },
    writes,
  };
}

describe('recovering an LCARS approval after a stale stored base', () => {
  it('refreshes the same target once and records the exact head for incremental review', async () => {
    const { deps, writes } = github();
    const concurrent = await Promise.allSettled([
      recoverStaleLcarsApproval(deps, input),
      recoverStaleLcarsApproval(deps, input),
    ]);
    expect(concurrent).toContainEqual({ status: 'fulfilled', value: true });
    await expect(recoverStaleLcarsApproval(deps, input)).resolves.toBe(true);
    expect(writes).toEqual([
      {
        method: 'POST',
        path: '/graphql',
        body: { id: 'PR_4201', base: 'main' },
        auth: 'Bearer fleet',
      },
    ]);
    expect(deps.claim).toHaveBeenCalledWith({
      reviewId: 123,
      base: 'main',
      mergeBase: tip,
    });
    expect(deps.recordRefresh).toHaveBeenCalledOnce();
  });

  it.each([
    ['an operator dismissal', { reason: 'Please review again' }],
    ['a moved head', { moved: true }],
    ['a stored base that matches the tip', { storedBase: tip }],
    ['a stored base that matches the true merge base', { mergeBase: stale }],
  ] as const)('leaves %s alone', async (_scenario, options) => {
    const { deps, writes } = github(options);
    await recoverStaleLcarsApproval(deps, input);
    expect(writes).toEqual([]);
    expect(deps.claim).not.toHaveBeenCalled();
  });

  it('attempts an ineffective refresh only once per head without publishing an approval', async () => {
    const { deps, writes } = github({ keepStale: true });
    await expect(recoverStaleLcarsApproval(deps, input)).rejects.toThrow(
      'still reports the stale',
    );
    await expect(recoverStaleLcarsApproval(deps, input)).rejects.toThrow(
      'still reports the stale',
    );
    expect(writes.map(({ method }) => method)).toEqual(['POST']);
    expect(deps.recordRefresh).not.toHaveBeenCalled();
  });

  it('keeps a head that moved during the refresh out of recovery review', async () => {
    const { deps, writes } = github({ moveDuringRefresh: true });
    await recoverStaleLcarsApproval(deps, input);
    expect(writes.map(({ method }) => method)).toEqual(['POST']);
    expect(deps.recordRefresh).not.toHaveBeenCalled();
  });

  it('recovers the verified receipt after GitHub applies a mutation with a lost response', async () => {
    const { deps, writes } = github({ loseMutationResponse: true });
    await expect(recoverStaleLcarsApproval(deps, input)).rejects.toThrow(
      'Lost mutation response',
    );
    await expect(recoverStaleLcarsApproval(deps, input)).resolves.toBe(true);
    expect(writes.map(({ method }) => method)).toEqual(['POST']);
    expect(deps.recordRefresh).toHaveBeenCalledOnce();
  });
});
