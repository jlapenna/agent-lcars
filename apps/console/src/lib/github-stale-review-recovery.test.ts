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

const label = 'merge:stale-base-detected';
const labelsPath = '/repos/jlapenna/homelab/issues/4201/labels';

function github({
  storedBase = stale,
  mergeBase = tip,
  reason = automaticDismissal,
  moved = false,
  failLabelOnce = false,
} = {}) {
  let stored = storedBase;
  let liveBase = 'main';
  const liveHead = moved ? 'd'.repeat(40) : head;
  const labels: { name: string }[] = [];
  const writes: { method: string; path: string; body?: unknown }[] = [];
  let attempt: StaleApprovalAttempt | undefined;
  const claim = vi.fn(async (refresh: StaleApprovalRefresh) => {
    if (attempt !== undefined) return false;
    attempt = { ...refresh, refreshed: false };
    return true;
  });
  const recordRefresh = vi.fn(async () => {
    if (attempt !== undefined) attempt.refreshed = true;
  });
  const fetchImpl: typeof fetch = async (url, init) => {
    const { pathname: path } = new URL(String(url));
    const method = init?.method ?? 'GET';
    if (path === '/graphql') {
      expect(JSON.parse(String(init?.body)).query).toMatch(/^\s*query\b/u);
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
    if (path.endsWith('/pulls/4201') && method === 'GET') {
      return Response.json({
        state: 'open',
        draft: false,
        merged: false,
        base: { ref: liveBase, sha: stored },
        head: { sha: liveHead, repo: { full_name: input.repo } },
        labels,
      });
    }
    if (
      path === `/repos/${input.repo}/labels/${encodeURIComponent(label)}` &&
      method === 'GET'
    ) {
      return Response.json({ name: label });
    }
    if (path === labelsPath && method === 'POST') {
      writes.push({ method, path, body: JSON.parse(String(init?.body)) });
      if (failLabelOnce) {
        failLabelOnce = false;
        return new Response(null, { status: 502 });
      }
      labels.push({ name: label });
      return Response.json(labels);
    }
    if (
      path === `${labelsPath}/${encodeURIComponent(label)}` &&
      method === 'DELETE'
    ) {
      writes.push({ method, path });
      labels.length = 0;
      return Response.json([]);
    }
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
    operatorRefresh: () => {
      stored = tip;
    },
    operatorRetarget: () => {
      liveBase = 'release';
    },
  };
}

describe('recovering an LCARS approval after a stale stored base', () => {
  it('labels the stalled PR once and makes the exact head eligible after an operator refresh', async () => {
    const { deps, writes, operatorRefresh } = github();
    await expect(recoverStaleLcarsApproval(deps, input)).resolves.toBe(false);
    await expect(recoverStaleLcarsApproval(deps, input)).resolves.toBe(false);
    expect(deps.claim).toHaveBeenCalledExactlyOnceWith({
      reviewId: 123,
      base: 'main',
      mergeBase: tip,
    });
    expect(deps.recordRefresh).not.toHaveBeenCalled();
    expect(writes).toEqual([
      { method: 'POST', path: labelsPath, body: { labels: [label] } },
    ]);

    operatorRefresh();
    await expect(recoverStaleLcarsApproval(deps, input)).resolves.toBe(true);
    await expect(recoverStaleLcarsApproval(deps, input)).resolves.toBe(true);
    expect(deps.recordRefresh).toHaveBeenCalledOnce();
    expect(writes.at(-1)).toEqual({
      method: 'DELETE',
      path: `${labelsPath}/${encodeURIComponent(label)}`,
    });
  });

  it.each([
    ['an operator dismissal', { reason: 'Please review again' }],
    ['a moved head', { moved: true }],
    ['a stored base that matches the tip', { storedBase: tip }],
    ['a stored base that matches the true merge base', { mergeBase: stale }],
  ] as const)('leaves %s alone', async (_scenario, options) => {
    const { deps, writes } = github(options);
    await expect(recoverStaleLcarsApproval(deps, input)).resolves.toBe(false);
    expect(writes).toEqual([]);
    expect(deps.claim).not.toHaveBeenCalled();
  });

  it('does not verify a refreshed receipt after a maintainer retargets the PR', async () => {
    const { deps, operatorRefresh, operatorRetarget } = github();
    await recoverStaleLcarsApproval(deps, input);
    operatorRefresh();
    operatorRetarget();
    await expect(recoverStaleLcarsApproval(deps, input)).resolves.toBe(false);
    expect(deps.recordRefresh).not.toHaveBeenCalled();
  });

  it('retries a transient labeling failure without reserving another attempt', async () => {
    const { deps, writes } = github({ failLabelOnce: true });
    await expect(recoverStaleLcarsApproval(deps, input)).rejects.toThrow('502');
    await expect(recoverStaleLcarsApproval(deps, input)).resolves.toBe(false);
    expect(deps.claim).toHaveBeenCalledOnce();
    expect(writes).toHaveLength(2);
  });
});
